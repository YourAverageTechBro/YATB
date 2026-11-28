# Export

Export renders the saved EDL revision to a new MP4 and posts it as the next review version. It never overwrites an earlier render.

## Sub-features

- `render` snaps video to the frame grid and selects it in one `fps` + `select` pass. Audio is `atrim`'d per clip and joined with 12 ms `acrossfade`s, and each outgoing clip runs 12 ms long so the total length is exact. The encode is H.264 CRF 18 with AAC at 192k.
- `no-overwrite` writes ffmpeg's output to `.partial-<uuid>.mp4` and hard-links it to `<slug>-v<N>-r<rev>-<stamp>.mp4`.
- `destination` is `YATB_REVIEW_EXPORT_DIR` if set, else `~/Videos/edits/<slug>/review-exports/` when that folder exists, else `exports/<slug>/` beside the DB.
- `post-next` adds the next draft with the note `Edited from vN (edit rR): C clips, S s`.

## How to get to it (user POV)

- In the editor, click `Export as vN+1`, watch `Rendering N%`, then click `Open vN+1`.

## Driving it with drive-editor.mjs

- It clicks Export and waits for `Open v2`, with a timeout of up to 10 minutes.
- It asserts the posted draft's file is under the export dir, that `ffprobe` video duration is within 70 ms of the edit, and that audio is within 50 ms of video.
- It then opens v2, asserts the edit note, and seeks to check that Chrome decodes a frame.

## Gotchas

- Rendering decodes the whole source once. That takes about 25 s for a 5-minute 1080×1920 HEVC file on Apple silicon.
- Files are large at CRF 18, about 270 MB for 170 s.
