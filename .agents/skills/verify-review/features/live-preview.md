# Live preview

The right-hand player plays the original recordings, skipping every cut span and handing off from one section's recording to the next, so Thomas hears the edit without rendering. Overlays draw on top of it.

## Sub-features

- `skip` uses a requestAnimationFrame loop that seeks to the next clip's start 20 ms before a clip ends.
- `handoff` keeps one `<video>` per recording in the script. At a section's end, playback pauses that video and starts the next section's at its first kept frame.
- `stop-at-end` pauses after the last clip of the last section.
- `overlays` draws active overlays at their box. Overlay video follows the edit clock, muted.
- `follow` keeps the timeline and transcript scrolling with the playhead during playback.

## How to get to it (user POV)

- Press Space, or the `Play` button under the video.

## Driving it with drive-editor.mjs

- It clicks the last kept word of the main take and plays muted for 5 s, sampling the active video (`.ed-stage > video[data-active]`) every 40 ms.
- It asserts that playback handed off from the main take to the CTA, and that no sample in either recording fell inside a cut, with 60 ms of tolerance.

## Gotchas

- A single frame or a few ms of audio from a cut can leak through when a seek is slow. The export is exact.
- Playwright's own Chromium cannot decode the camera footage. Use `channel: 'chrome'`.
