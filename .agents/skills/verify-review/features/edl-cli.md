# EDL CLI

`npm run review -- edl <slug> [--version N]` prints Thomas's edit as JSON, so editing agents can pick it up. `npm run review -- source <slug> <file>` adds a recording, b-roll clip, or image to a project.

## Sub-features

- `select-edit` prints the newest saved edit by default. `--version N` prints the edit draft N was rendered from, and fails for a draft made outside the editor.
- `json` returns `revision`, `savedAt`, `renderedAs` (draft versions), `editedDurationMs`, `sections`, and `overlays`. Each section has its source `label`, `sourceFile`, `editedStartMs`, and `clips` with source in/out and edited start.
- `cuts` lists each section's removed spans with the words they removed, and `keptText` gives the transcript of what stays.

## How to get to it (user POV)

- From the repo root, run `YATB_REVIEW_DB=<db> npm run review -- edl <slug>`.

## Driving it with drive-editor.mjs

- It adds both recordings with `source` before opening the editor.
- After export, it runs `edl <slug> --version 1` and asserts the revision, the section labels `Main take,CTA`, two overlays, and non-empty `keptText`.
- It saves the JSON as `edl.json` evidence.

## Gotchas

- `cuts` and `keptText` are `null` until the editor has been opened once, because probe and words come from the analysis cache.
