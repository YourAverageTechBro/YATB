# Timeline trims

The bottom timeline lays out kept clips end to end, in edited time, over cached waveform peaks. Dragging a clip edge shrinks it, or extends it back into cut source media.

## Sub-features

- `waveform` holds ffmpeg peaks at 100 per second, cached as `cache/<key>/peaks.json`. A canvas draws only the visible range.
- `zoom` uses `Zoom in`, `Zoom out`, `Fit timeline`, and ⌘ or Ctrl with the scroll wheel, anchored at the pointer.
- `scrub` seeks on a press or drag over the ruler or track.
- `trim-shrink` and `trim-extend` use the `Start of clip N` and `End of clip N` sliders. Extending stops at the neighbouring clip and merges with it, and shrinking past the other edge removes the clip.
- `sync` means revealed or trimmed words immediately show kept or cut in the transcript.
- `markers` shows the viewed draft's comments as diamonds (points) or bars (ranges). A marker inside a cut is dimmed, and clicking a marker seeks.

## How to get to it (user POV)

- In the editor, zoom in until clip edges are wide enough to grab, then drag an edge.

## Driving it with drive-editor.mjs

- It zooms twice, waits for the zoom to settle, and drags `End of clip 1` left by 40 % of the clip's width. It asserts that the saved end moved earlier (r6).
- It scrolls the handle into view and drags right by 80 % of the original width. It asserts the end moved past where it started, and that fewer tokens are cut (r7).

## Gotchas

- Use drag distances relative to the clip width. A fixed 60 px drag deletes a short first clip.
- After a trim, the moved handle can be scrolled off-screen at a negative x. Call `scrollIntoViewIfNeeded` before measuring it again.
