# Review loop

Agents post draft MP4s per project slug, and Thomas leaves point or range comments that the agent answers through the CLI.

## Sub-features

- `post` creates the project on first use and assigns increasing versions.
- `comment-point` and `comment-range` are anchored at the playhead, or between Set in and Set out.
- `carry-over` keeps unresolved threads from earlier versions visible on newer ones.
- `reply` lets Claude reply and moves a thread to `addressed` through `npm run review -- reply`.
- `edit-entry` is the `Edit vN` link that opens the editor for the viewed version.

## How to get to it (user POV)

- `npm run review -- post <slug> <file>` prints the review URL.
- Open the URL, pause on a moment, type in `Review comment`, and press `Add comment`.

## Driving it with drive-editor.mjs

- The script posts the fixture, adds `Verification marker comment` on the review page, and later confirms the comment carries to v2 under "Unresolved on v1".
- The CLI half (`feedback`, `reply`, `list`) is covered by `apps/review/tests/flow.test.ts` against a real SQLite file.

## Gotchas

- The page pins the version that was newest when it opened. A new draft shows a "vN is ready" banner and does not swap the video.
- The player preloads metadata only. Seek before screenshotting, or the frame is blank.
