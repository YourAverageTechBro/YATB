---
name: verify-review
description: Drive the local YATB Review app (apps/review) in real Google Chrome against a throwaway database to prove draft review, timestamped comments, the Descript-style script editor over a project's original recordings (sections, overlays), export, and the review CLI (post, source, feedback, reply, list, edl). Use after changes to apps/review routes, the editor, edit or EDL math, whisper or waveform analysis, ffmpeg export, the SQLite store, or the CLI.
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

The scripted editor journey adds recordings through the real CLI, then drives the editor and the review page with real mouse and keyboard input:

```sh
YATB_REVIEW_DB="$V/review.db" YATB_REVIEW_EXPORT_DIR="$V/exports" \
REVIEW_FIXTURE=/absolute/path/to/talking-head.mp4 REVIEW_FIXTURE_2=/absolute/path/to/cta.mp4 \
REVIEW_EVIDENCE=.pr-artifacts/<branch>/verify-review \
node .agents/skills/verify-review/scripts/drive-editor.mjs
```

Use a fixture with real speech of at least a minute, such as `~/Desktop/new_app_glendy_ep_1.MP4`, and a short second recording as `REVIEW_FIXTURE_2`, such as `~/Desktop/new_app_glendy_ep_1_cta.MP4`. Both are read-only, because exports always go to new files. Each assertion prints `ok …`, and a run ends in `PASS <slug>` with exit code 0. On failure the script prints `FAIL …`, saves `failure.png`, keeps the recording, and exits 1. Set `HEADED=1` to watch it.

A second drive covers the agent edit CLI (`script`, `cut`, `edit`, a stale and a fresh `save-edit`), the `Frame` menu and dragging the video, a 16:9 export's size, and comment attachments (photo, video, optional PDF, a refused `.html`, and cleanup on delete). It needs no second recording and writes `cli-session.txt` and `feedback.txt` beside its screenshots:

```sh
YATB_REVIEW_DB="$V/review.db" REVIEW_FIXTURE=/absolute/path/to/talking-head.mp4 REVIEW_PDF=/absolute/path/to/any.pdf \
REVIEW_EVIDENCE=.pr-artifacts/<branch>/new-features \
node .agents/skills/verify-review/scripts/drive-cli-frame-attachments.mjs
```

For evidence you can publish, generate the fixture instead of using real footage: `say -o main.aiff "<a minute of text with [[slnc 1500]] pauses>"`, then mux it under `testsrc2=s=1080x1920`. The caption check needs a pause of 0.8 s or more between two lines, and the CTA needs more than 5 s of speech after the main take's last word.

Stable handles for manual drives (T3 or Codex browser) and for extending the script:

- **Review page.** `Attach` (a hidden `input[type=file]`; drive it with `setInputFiles`), `Files to attach` (list, each with `Remove <name>`), `Draft version`, `Edit vN` (link), `Open editor` (link, for a project with recordings and no drafts), `Copy prompt for Claude`, `Review comment`, `Add comment`, `Set in`, `Set out`, `Filter comments`, `Play video`, and `Seek video`.
- **Editor header.** `Review` (back link), the `status` role (`No edits yet`, `Saving…`, `Saved rN`, `Save failed`), `Undo`, `Redo`, `Frame` (combobox: `Frame: recording`, `Frame: 9:16 vertical`, `Frame: 16:9 wide`, `Frame: 1:1 square`), `Captions` (toggle, `aria-pressed`), `Add` (menu: a recording under "Add to the script"; `Text` or a source under "Overlay at the playhead"; `Import media from a file path…` with `Absolute path`, `Name (optional)`, and `Import`), `Collapse cuts` or `Show cuts`, `Export as vN`, `Export progress`, and `Open vN`.
- **Transcript.** Each recording is a region `Script section N: <label>` with `Move <label> up`, `Move <label> down`, and `Remove <label> from the script`. Tokens are `.ed-transcript [data-s="<section>"][data-i="<index>"]`. Cut tokens carry `data-cut`, pause tokens `data-gap`, the playing word `data-current`, and the selection `data-selected`.
- **Transcript gestures.** Drag to select, double-click to select one word, Shift-click to extend, ⌫ or Delete to cut, R to restore, ⏎ to fix the words' text in the `Corrected text` box (Enter applies, Esc cancels), Esc to clear. Corrected tokens carry `data-edited`. ⌘Z and ⇧⌘Z undo and redo, and Space plays.
- **Selection bar buttons.** `Cut`, `Restore`, and `Edit text`. Restore stays disabled unless the selection contains cut words.
- **Timeline tools.** The `Timeline tool` group holds `Select` (key A) and `Blade` (key X), with `aria-pressed` on the active one, plus `Delete clip` while a clip is selected. In Blade mode, clicking the track splits the clip under the pointer. In Select mode, clicking a clip selects it (`.ed-clip[data-selected]`) and ⌫ deletes it.
- **Timeline.** `Zoom in`, `Zoom out`, and `Fit timeline`. Clips are `.ed-clip[data-section][data-clip]`, numbered across sections. Clip edges are sliders named `Start of clip N` and `End of clip N`, whose `aria-valuenow` is the source millisecond. Overlays are `Overlay <text or label>` bars, with `Start of overlay …` and `End of overlay …` sliders. Comment markers are buttons named `Comment at m:ss.s: <body>`.
- **Preview.** The playing recording is `.ed-stage > video[data-active]`. Overlays are `.ed-overlay[data-overlay="<id>"]`, and the selected one has a `Resize overlay` corner. The inspector under the video has `Overlay text` and `Delete overlay`. The recordings themselves are `.ed-overlay[data-overlay="video"]`: drag to move, and selecting them shows the `Video` inspector with `Video size` and `Fill frame`. The live caption is the image named `Caption` (its `alt` is the cue text) inside `.ed-overlay[data-overlay="captions"]`; selecting it shows `Hide captions`. The `Play` / `Pause` button sits below.

Read state back through the same server the browser uses:

- `GET /api/projects/<slug>/editor[?v=N]` returns `sources` (probe, words, peaks), `base` (the edit draft N was rendered from, else the newest saved edit), and comment `markers` pinned to source moments.
- `GET /api/projects/<slug>` returns drafts and comments.
- `npm run review -- edl <slug> [--version N]` prints the edit JSON agents consume. Run it with the same `YATB_REVIEW_DB`.

## Evidence

Write everything under `.pr-artifacts/<branch>/` and keep that path out of git (`.git/info/exclude`). The drive writes numbered screenshots, `editor-drive.mp4` / `.gif` / `.webm`, and `edl.json`. Recordings are private: keep evidence local and describe it in PR text instead of uploading it.

Proof standards:

- **Drive the real user path.** Use mouse drags, keys, and buttons, not React setters or test-only routes.
- **Pair every action with a read-back.** Check the saved edit revision, the struck-through tokens, the posted draft row, `ffprobe` durations of the exported file, and its pixels where overlays should be.
- **Open the evidence before claiming anything.** A screenshot of the wrong page or a blank player is a failed proof.

## Cleanup

1. Stop the Vite process this run started, by its task ID. Never kill by name, because Thomas may have his own review server on `3002`.
2. Delete `$V`, which holds the DB, cache, and exports.
3. Keep `.pr-artifacts/`.

## Features

See [features/README.md](features/README.md).
