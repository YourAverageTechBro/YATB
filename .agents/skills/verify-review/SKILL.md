---
name: verify-review
description: Drive the local YATB Review app (apps/review) in real Google Chrome against a throwaway database to prove draft review, timestamped comments, the Descript-style transcript/timeline editor, EDL export, and the review CLI (post, feedback, reply, list, edl). Use after changes to apps/review routes, the editor, EDL math, whisper or waveform analysis, ffmpeg export, the SQLite store, or the CLI.
---

# Verify YATB Review

Review is a local Vite app with an in-process API (`apps/review/server/plugin.ts`), a SQLite store, and a CLI (`npm run review -- …`). Everything runs on this machine. Never point a verification run at the real database (`~/.yatb-review/review.db`) or write exports into an edit folder you did not create.

## Launch

Use a fresh scratch directory and a port other than Thomas's usual `3002`, so the run never touches his live instance:

```sh
V=$(mktemp -d)/verify-review && mkdir -p "$V/exports"
cd apps/review
YATB_REVIEW_DB="$V/review.db" YATB_REVIEW_EXPORT_DIR="$V/exports" \
  npx vite --host 127.0.0.1 --port 3012 --strictPort
```

The server is ready when it prints `Local:   http://127.0.0.1:3012/`. Keep the terminal or background task ID, because teardown stops exactly that process. The analysis cache (whisper words, waveform peaks, probe) lives in `$V/cache`, next to the DB.

One-time harness install, kept outside the repo so the workspace lockfile never changes:

```sh
mkdir -p ~/.cache/yatb-verify-review && cd ~/.cache/yatb-verify-review
echo '{"private":true}' > package.json && npm install playwright-core@1.64.1
```

The drive launches the installed Google Chrome (`channel: 'chrome'`). Playwright's bundled Chromium has no H.264 or HEVC decoder, so it cannot play camera footage or exports.

## Doctor

```sh
YATB_REVIEW_DB="$V/review.db" .agents/skills/verify-review/scripts/doctor.sh
```

It passes only when the app shell and `/api/projects` respond, an unknown draft's editor route returns `404`, `ffmpeg`, `ffprobe`, and `whisper-cli` are on PATH, a whisper model resolves (`YATB_WHISPER_MODEL`, `~/.yatb-review/models/`, or `~/Videos/edits/*/models/`), Chrome and `playwright-core` are installed, and `YATB_REVIEW_DB` is not the real database. Run it before the first drive and after any failure.

## Drive

The scripted editor journey posts a fixture through the real CLI, then drives the review page and the editor with real mouse and keyboard input:

```sh
YATB_REVIEW_DB="$V/review.db" YATB_REVIEW_EXPORT_DIR="$V/exports" \
REVIEW_FIXTURE=/absolute/path/to/talking-head.mp4 \
REVIEW_EVIDENCE=.pr-artifacts/<branch>/verify-review \
node .agents/skills/verify-review/scripts/drive-editor.mjs
```

Use a fixture with real speech of at least a minute, such as `~/Desktop/cloudflare_clairic.MP4`. It is read-only, because exports always go to new files. Each assertion prints `ok …`, and a run ends in `PASS <slug>` with exit code 0. On failure the script prints `FAIL …`, saves `failure.png`, keeps the recording, and exits 1. Set `HEADED=1` to watch it.

Stable handles for manual drives (T3 or Codex browser) and for extending the script:

- **Review page.** `Draft version`, `Edit vN` (link), `Copy prompt for Claude`, `Review comment`, `Add comment`, `Set in`, `Set out`, `Filter comments`, `Play video`, and `Seek video`.
- **Editor header.** `Review` (back link), the `status` role (`No edits yet`, `Saving…`, `Saved rN`, `Save failed`), `Undo`, `Redo`, `Collapse cuts` or `Show cuts`, `Export as vN`, `Export progress`, and `Open vN`.
- **Transcript.** Tokens are `.ed-transcript [data-i="<index>"]`. Cut tokens carry `data-cut`, pause tokens `data-gap`, the playing word `data-current`, and the selection `data-selected`.
- **Transcript gestures.** Drag to select, double-click to select one word, Shift-click to extend, ⌫ or Delete to cut, R to restore, Esc to clear. ⌘Z and ⇧⌘Z undo and redo, and Space plays.
- **Selection bar buttons.** `Cut` and `Restore`. Restore stays disabled unless the selection contains cut words.
- **Timeline tools.** The `Timeline tool` group holds `Select` (key A) and `Blade` (key X), with `aria-pressed` on the active one, plus `Delete clip` while a clip is selected. In Blade mode, clicking the track splits the clip under the pointer. In Select mode, clicking a clip selects it (`.ed-clip[data-selected]`) and ⌫ deletes it.
- **Timeline.** `Zoom in`, `Zoom out`, and `Fit timeline`. Clip edges are sliders named `Start of clip N` and `End of clip N`, whose `aria-valuenow` is the source millisecond. Comment markers are buttons named `Comment at m:ss.s: <body>`.
- **Preview.** `.ed-video video` and the `Play` / `Pause` button.

Read state back through the same server the browser uses:

- `GET /api/drafts/<id>/editor` returns probe, words, peaks, and the latest EDL.
- `GET /api/projects/<slug>` returns drafts and comments.
- `npm run review -- edl <slug> [--version N]` prints the EDL JSON agents consume. Run it with the same `YATB_REVIEW_DB`.

## Evidence

Write everything under `.pr-artifacts/<branch>/` and keep that path out of git (`.git/info/exclude`). The drive writes numbered screenshots, `editor-drive.mp4` / `.gif` / `.webm`, and `edl.json`.

Proof standards:

- **Drive the real user path.** Use mouse drags, keys, and buttons, not React setters or test-only routes.
- **Pair every action with a read-back.** Check the saved EDL revision, the struck-through tokens, the posted draft row, and `ffprobe` durations of the exported file.
- **Open the evidence before claiming anything.** A screenshot of the wrong page or a blank player is a failed proof.

## Cleanup

1. Stop the Vite process this run started, by its task ID. Never kill by name, because Thomas may have his own review server on `3002`.
2. Delete `$V`, which holds the DB, cache, and exports.
3. Keep `.pr-artifacts/`.

## Features

See [features/README.md](features/README.md).
