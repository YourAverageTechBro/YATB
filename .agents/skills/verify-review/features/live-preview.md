# Live preview

The right-hand player plays the source file but skips every cut span as it plays, so Thomas hears the edit without rendering.

## Sub-features

- `skip` uses a requestAnimationFrame loop that seeks to the next clip's start 20 ms before a clip ends.
- `stop-at-end` pauses after the last clip.
- `follow` keeps the timeline and transcript scrolling with the playhead during playback.

## How to get to it (user POV)

- Press Space, or the `Play` button under the video.

## Driving it with drive-editor.mjs

- It positions the video 1.5 s before the first cut and plays muted for 3.5 s, sampling `currentTime` every 40 ms.
- It asserts that playback crossed into the next clip and that no sample fell inside a cut, with 60 ms of tolerance.

## Gotchas

- A single frame or a few ms of audio from a cut can leak through when a seek is slow. The export is exact.
- Playwright's own Chromium cannot decode the camera footage. Use `channel: 'chrome'`.
