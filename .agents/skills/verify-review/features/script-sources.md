# Script sources and overlays

A project keeps its original recordings as sources. An edit is always made of those recordings: an ordered list of script sections, each holding kept clips (source milliseconds) of one recording, plus overlays placed in edited time. A rendered draft is never edited again. `Edit vN` reopens the edit that draft was rendered from.

## Sub-features

- `sources` are added with `npm run review -- source <slug> <file> [--label]`, or in the editor with `Add → Import media from a file path…`. Files are read in place and never changed. Adding the same path twice returns the existing source.
- `import-check` runs ffprobe before a file becomes a source, from the CLI or the editor. A file with no video or image stream (text, audio-only, corrupt) is refused with a readable error and adds nothing.
- `missing` probes each source on its own. If a recording's file is moved or deleted later, the editor still opens, shows a "Can't read <label>" banner, and leaves out that recording's sections and overlays.
- `adopt-draft` covers a project posted before sources existed. Opening its editor adopts the opened draft's file as the first source. Edits saved per draft become project edits over that file. This runs on every open, inside the write lock, and `edl_migrated` records each row it has handled, so it never duplicates and still picks up edits an older server saves later. Rows whose file is gone are skipped.
- `add-to-script` is `Add → <recording>` under "Add to the script". It inserts the whole recording after the section under the playhead, moves the playhead there, and scrolls its transcript into view.
- `sections` reorder with the Move up and Move down buttons and leave with Remove. Deleting a section's last clip removes the section.
- `text-overlay` is `Add → Text`. It is edited in the `Overlay text` box under the preview, which saves on blur.
- `media-overlay` is `Add → <source>` under "Overlay at the playhead", for b-roll video or images.
- `overlay-edit` lets you drag an overlay on the video to move it, and drag its corner to resize. On the timeline's overlay lane, drag a bar to retime it and drag its edges to change its length. Overlays that overlap in time stack on separate rows. ⌫ or `Delete overlay` removes the selected one.
- `boundary` is `POST /api/projects/<slug>/edits`. It rejects sections from outside the project, image sections, and empty edits, and clamps clips and video overlays to their media.

## How to get to it (user POV)

- Run `npm run review -- source <slug> ~/Desktop/take.MP4` for each recording, then open `#/p/<slug>` and click `Open editor`.

## Driving it with drive-editor.mjs

- Set `REVIEW_FIXTURE_2` to a second recording, such as a CTA. Otherwise the drive adds the main take twice.
- It adds the CTA to the script and asserts a second section, its transcript, its timeline clip, and that the playhead moved to it. It then cuts CTA words, which must leave the main section untouched, and reorders the sections and undoes the reorder.
- It adds a text overlay, edits its words, and drags it up on the video. It imports a generated magenta PNG as `Logo` and overlays it.
- After export, it comments 1 s into the CTA on v1, reopens `Edit v1`, and asserts that the marker sits where the comment was left. It then cuts words early in the main take and asserts that the marker moves earlier by the same amount.

## Gotchas

- Text renders through a canvas in the browser, with the font size following the box width. The export burns in that same PNG, so text overlays cannot be exported from the CLI.
- `frame` is the edit's output shape: `Frame` (`auto`, `9:16`, `16:9`, `1:1`). `auto` keeps a full-frame recording's size; for a recording inside black bars (probe `picture`, from `cropdetect` at three moments) it uses the picture's shape with a 1080 short side. By default each recording fills the frame, centered. Select `Video` on the preview to drag it, set `Video size`, or `Fill frame` to reset; the box is saved as `frame.video`. The rate is the first section's.
- Overlays stay at their edited time. Cutting earlier material does not move them, unlike comment markers.
