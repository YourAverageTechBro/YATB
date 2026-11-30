# Captions

Captions are generated from the edit's own transcript, the same words shown in the script. They show only the kept words, in edited time, with Thomas's text corrections applied, and the export burns in exactly what the preview shows.

## Sub-features

- `ready` means every video is transcribed before anyone edits it. `npm run review -- source` and `post` transcribe the file before returning (`Transcribed N words. Ready to edit.`). When the server starts, it transcribes any project recording that lacks a cached transcript, one whisper job at a time.
- `cues` come from `captionCues` in `shared/edit.ts`. It groups kept words into lines of up to 4 words or 24 characters, breaks at punctuation and at pauses over 0.5 s, and holds each line up to 0.4 s or until the next one starts. The preview, the export, and `edl` all call it.
- `correct` means selecting words and pressing ⏎ (or `Edit text`), typing, then pressing Enter. Equal word counts map one to one. Otherwise the first word takes the whole text and the rest go blank, which hides them from captions. Corrections live in the edit (`corrections`), so undo, redo and every later version keep them. Timing never changes.
- `toggle` is the `Captions` header button. Captions default to on.
- `position` works by dragging the caption on the video, or its corner to resize. The box is saved as `captions.box`.
- `export` works like this: the browser renders one PNG per cue at output resolution, plus a transparent blank, all the same size. The server checks the count against its own cue list, writes an ffconcat playlist, and overlays it above every other overlay.

## Driving it with drive-editor.mjs

- It asserts that `source` printed `Transcribed N words` for both recordings, and that the editor's first load has words and peaks `ready`.
- It clicks a kept word and asserts that the `Caption` image's alt contains it. It then double-clicks the word, presses Enter, types `GLENDEE`, and presses Enter. It asserts the saved correction, the transcript token, the caption text, and unchanged timing.
- After export, it reads `edl --version 1` captions, finds the corrected cue and a pause, and compares white pixels in the caption box. The corrected line must be burned in, and the pause must be clean.

## Gotchas

- A press on the transcript drops focus from any button, so Enter and Space reach the editor instead of re-clicking the last header button.
- Overlays default to the top of the frame, away from the caption box. Captions draw above overlays in both the preview and the export, so an overlay under the captions can't be grabbed there.
- An export with captions needs the editor to render the images. The server refuses `captions need N rendered images` otherwise.
