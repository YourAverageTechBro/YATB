# YATB Review verification map

The user-facing surfaces of `apps/review` are draft review with timestamped comments, the script editor over a project's original recordings, export, and the agent CLI.

## Baseline preconditions

- One Vite instance on port 3012, with a throwaway `YATB_REVIEW_DB` and `YATB_REVIEW_EXPORT_DIR`.
- The doctor passes.
- A speech fixture of at least a minute, and optionally a second short recording (a CTA) for the two-section journey.

## Driving conventions

- Use real Chrome through `scripts/drive-editor.mjs`, or a browser tool with the handles in `SKILL.md`.
- Wait for `Saved rN` before reading the edit back. Saves are sequential, so the number counts edits, undo and redo included.
- Read the newest edit from `GET /api/projects/<slug>/editor` (no `v`) as `base.edit`.
- After any zoom, let the timeline settle, then scroll a clip handle into view before measuring it. Zoom re-anchors the scroll on the next frame, and a handle can sit off-screen at a negative x.
- A short cut leaves two handles within a few pixels. Zoom until `document.elementFromPoint` at the handle's centre is the handle you mean to drag.

## Proof and skip reporting

- Pair each edit with the saved EDL or a CLI read-back.
- For export, check the new file's durations with `ffprobe`, check that it decodes in Chrome, and check that it posted as the next draft.
- If whisper or the model is missing, report the editor as unproven. Don't fake a transcript.

## Features

- [Review loop](./review-loop.md)
- [Script sources and overlays](./script-sources.md)
- [Captions](./captions.md)
- [Transcript editing](./transcript-editing.md)
- [Timeline trims](./timeline-trims.md)
- [Live preview](./live-preview.md)
- [Export](./export.md)
- [EDL CLI](./edl-cli.md)
