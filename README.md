# Your Average Tech Bro

This npm-workspaces monorepo contains the applications for Your Average Tech Bro. Both applications run on TanStack Start and Cloudflare Workers.

## Repository layout

```text
apps/
  web/    Consulting website and Cloudflare Worker
  studio/ Private video production workspace and Cloudflare Worker
docs/
  migration/    Migration plan, architecture, and decision log
```

Add future applications under `apps`. Keep code inside an application until another application needs the same contract.

## Run the website

Install Node.js 22 or newer, then run these commands from the repository root:

```sh
npm ci
cp apps/web/.dev.vars.example apps/web/.dev.vars
npm run dev
```

Replace both placeholder values in `apps/web/.dev.vars` if you need to exercise Stripe. The landing page does not need Stripe credentials.

Open `http://localhost:3000`.

## Run Studio

Create the local D1 database and start Studio:

```sh
npx wrangler d1 migrations apply yatb-studio --local --cwd apps/studio
BETTER_AUTH_SECRET=replace-with-at-least-32-random-characters \
APP_ORIGIN=http://localhost:3001 EMAIL_MODE=capture \
EMAIL_FROM=studio@studio-mail.youraveragetechbro.com DRAFT_AI_MODE=stub npm run dev:studio
```

Set a random `BETTER_AUTH_SECRET` with at least 32 characters. Open
`http://localhost:3001`. Local authentication messages are stored in the
`email_outbox` D1 table. Production sends them through the restricted
`AUTH_EMAIL` Cloudflare Email Sending binding.

Local review playback uses authenticated R2 progressive media. Production
copies published drafts into Cloudflare Stream (`STREAM` binding) and plays
signed HLS. Apply `0010_draft_stream.sql` and set `STREAM_WEBHOOK_SECRET`
after attaching the Stream webhook. See `docs/studio/production-runbook.md`.

## Run Review

Review is a local-only frame.io-style player. Claude posts each draft render, Thomas
comments on timestamps in the browser, and Claude reads the open feedback from the
command line. It needs no auth and no cloud. Data lives in `~/.yatb-review/review.db`
(override with `YATB_REVIEW_DB`).

```sh
npm run dev:review   # http://127.0.0.1:3002
npm run review -- post my-video ~/Videos/edits/my-video/cut-v1.mp4 --note "first cut"
npm run review -- feedback my-video          # open threads; add --all or --json
npm run review -- reply <id-prefix> "Trimmed the pause"   # marks the thread addressed
npm run review -- list
npm run review -- source my-video ~/Desktop/take.MP4 --label "Main take"   # a raw recording to edit, transcribed now
npm run review -- edl my-video               # Thomas's edit as JSON
```

Thomas resolves or reopens addressed threads in the browser. The editor
(`Edit vN`, or `Open editor` on a project with recordings) always works on the
original recordings: script sections of kept clips plus text, image, and video
overlays. Captions come from the same transcript: fix a word in the script (select it,
press Enter) and its caption changes. Export renders the edit and posts it as the next draft. The CLI runs on plain
Node 22.18+ and prints a Node SQLite experimental warning.

## Check a change

Run the type and Cloudflare binding checks:

```sh
npm run check
```

Build the production Worker and prerendered landing page:

```sh
npm run build
```

Run the production output locally:

```sh
npm run preview
```

## Deploy the website

Authenticate Wrangler with the Cloudflare account that owns the project:

```sh
npx wrangler login
npx wrangler whoami
```

Set the production Stripe secret once for the `yatb-web` Worker:

```sh
npx wrangler secret put STRIPE_SECRET_KEY --cwd apps/web
```

Deploy the checked and built application:

```sh
npm run deploy:web
```

`apps/web/wrangler.jsonc` defines the Worker name, runtime date, non-secret bindings, and canonical application origin. The Stripe price ID is a public identifier stored there as a Worker variable. Run `npm run cf-typegen --workspace @yatb/web` after you change that file.

Studio deployment remains separate. Follow the checked production procedure in
[`docs/studio/production-runbook.md`](docs/studio/production-runbook.md). The
runbook separates validation, migration, and deployment so no production write
is hidden inside a check command.

The custom domain migration keeps `www.youraveragetechbro.com` as the canonical hostname and redirects the apex domain to `www`. Verify the `workers.dev` deployment before changing production DNS.
