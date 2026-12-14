# Review loop

Agents post draft MP4s per project slug, and Thomas leaves point or range comments that the agent answers through the CLI.

## Sub-features

- `post` creates the project on first use and assigns increasing versions.
- `comment-point` and `comment-range` are anchored at the playhead, or between Set in and Set out.
- `carry-over` keeps unresolved threads from earlier versions visible on newer ones.
- `reply` lets Claude reply and moves a thread to `addressed` through `npm run review -- reply`.
- `edit-entry` is the `Edit vN` link that opens the editor for the viewed version.
- `new-from-video` is `New project from a video` on the home page. The server opens Finder's picker (macOS only, 501 elsewhere), creates the project with that file as `Main take`, and opens the editor. Picking the same file again reopens its project.
- `attachments` add PDFs, photos (png, jpg, webp, gif, heic) and videos (mp4, m4v, mov, webm) to a new root comment, with `Attach` or by pasting into `Review comment`. `POST /api/comments/:id/attachments` streams the raw body (filename in the URI-encoded `x-filename` header) to `<db dir>/attachments/<uuid>/<name>`, up to 4 GiB; other types get 415 and store nothing. Cards show images and videos inline and PDFs as a link, served from `/media/attachment/<id>` with the stored type. `feedback` prints `attached <kind>: <name> (<size>) <abs path>` under each comment, and `--json` adds `attachments`. Deleting a comment removes its replies' and its own files.

## How to get to it (user POV)

- `npm run review -- post <slug> <file>` prints the review URL.
- Open the URL, pause on a moment, type in `Review comment`, and press `Add comment`.

## Driving it with drive-editor.mjs

- The script posts the fixture, adds `Verification marker comment` on the review page, and later confirms the comment carries to v2 under "Unresolved on v1".
- The CLI half (`feedback`, `reply`, `list`) is covered by `apps/review/tests/flow.test.ts` against a real SQLite file.
- `drive-cli-frame-attachments.mjs` attaches a photo, a clip and a PDF in real Chrome, checks `feedback`, a refused `.html`, and cleanup on delete. `apps/review/tests/attachments.test.ts` covers the same server paths. For a manual check, set `input[type=file]` with a `DataTransfer` and dispatch `change`: browser tools often never surface the native chooser.
- The picker needs a human at Finder; drive the rest with `source`.

## Gotchas

- Replies and edits can't add attachments; only the root composer can.

- The page pins the version that was newest when it opened. A new draft shows a "vN is ready" banner and does not swap the video.
- The player preloads metadata only. Seek before screenshotting, or the frame is blank.
