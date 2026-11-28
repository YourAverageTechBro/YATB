# EDL CLI

`npm run review -- edl <slug> [--version N]` prints Thomas's manual edit as JSON, so editing agents can pick it up.

## Sub-features

- `select-draft` picks the newest edited draft by default, otherwise the newest draft. `--version N` picks one explicitly.
- `json` returns `revision`, `savedAt`, `sourceFile`, source and edited durations, and `clips` with source in/out and edited start.
- `cuts` lists each removed span with the words it removed, and `keptText` gives the transcript of what stays.

## How to get to it (user POV)

- From the repo root, run `YATB_REVIEW_DB=<db> npm run review -- edl <slug>`.

## Driving it with drive-editor.mjs

- After export, it runs `edl <slug> --version 1` and asserts the revision and clip count match the editor's saved EDL, and that `keptText` is non-empty.
- It saves the JSON as `edl.json` evidence.

## Gotchas

- `cuts` and `keptText` are `null` until the editor has been opened once, because probe and words come from the analysis cache.
