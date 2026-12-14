# Export

Export renders a saved edit revision from the original recordings to a new MP4 and posts it as the next review version, linked to that revision. It never overwrites an earlier render.

## Sub-features

- `render` handles each section separately. It snaps video to that recording's frame grid and selects it in one `fps` + `select` pass, then crops the part that shows and places it on the edit's frame (`placement` in `shared/edit.ts`, the same box the preview uses). The `select` sum is a balanced tree, because ffmpeg's parser fails past ~95 flat terms. Audio is `atrim`'d per clip and joined with 12 ms `acrossfade`s, and each outgoing clip runs 12 ms long so the total length is exact. A recording without audio gets silence. Sections are joined with `concat`. The encode is H.264 CRF 18 with AAC at 192k.
- `overlays` draws each overlay with `overlay=…:eof_action=repeat:enable='between(t,…)'`, so a still that ends a frame early never flashes off. Video overlays are trimmed from their offset and play at their `speed`, WebM is decoded with libvpx so alpha survives, images loop, and text arrives as the PNG the browser rendered for the preview.
- `no-overwrite` writes ffmpeg's output to `.partial-<uuid>.mp4` and hard-links it to `<slug>-r<rev>-<stamp>.mp4`.
- `destination` is `YATB_REVIEW_EXPORT_DIR` if set, else `~/Videos/edits/<slug>/review-exports/` when that folder exists, else `exports/<slug>/` beside the DB.
- `post-next` adds the next draft with `editRevision` set and the note `Edit rR: C clips from S recordings, O overlays, D s`.

## How to get to it (user POV)

- In the editor, click `Export as vN+1`, watch `Rendering N%`, then click `Open vN+1`.

## Driving it with drive-editor.mjs

- It clicks Export and waits for `Open v1`, with a timeout of up to 15 minutes.
- It asserts the posted draft links to the saved revision and its file is under the export dir, that `ffprobe` video duration is within 70 ms of the edit, and that audio is within 50 ms of video.
- It reads pixels from the export: the magenta logo inside its box only while its overlay runs, and white title text where it was dragged.
- It opens v1, asserts the edit note, and leaves a comment there for the marker check.

## Gotchas

- Rendering decodes each section's whole recording once. That takes about 25 s for a 5-minute 1080×1920 HEVC file on Apple silicon.
- Text overlays need the browser to render them, so only the editor can export an edit with text.
- Files are large at CRF 18, about 270 MB for 170 s.
