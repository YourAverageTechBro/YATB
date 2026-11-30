# Timeline trims

The bottom timeline lays out kept clips of every section end to end, in edited time, over each recording's cached waveform. Each section has its own colour and a label on its first clip. Dragging a clip edge shrinks it, or extends it back into cut source media of that recording.

## Sub-features

- `waveform` holds ffmpeg peaks at 100 per second, cached as `cache/<key>/peaks.json`. A canvas draws only the visible range.
- `zoom` uses `Zoom in`, `Zoom out`, `Fit timeline`, and ⌘ or Ctrl with the scroll wheel, anchored at the pointer.
- `scrub` seeks on a press or drag over the ruler or track.
- `trim-shrink` and `trim-extend` use the `Start of clip N` and `End of clip N` sliders. Extending stops at the neighbouring clip and merges with it, and shrinking past the other edge removes the clip.
- `blade` is X or the `Blade` button. Clicking the track splits the clip under the pointer into two touching clips. A split adds no cut, keeps the edit the same length, and plays straight through without a seek.
- `select-delete` is A or the `Select` button. Click a clip to select it, then ⌫ or `Delete clip` cuts exactly that clip, and its words strike through. Esc clears the selection, and undo or redo drops it.
- `sync` means revealed or trimmed words immediately show kept or cut in the transcript.
- `markers` shows the opened draft's comments as diamonds (points) or bars (ranges), pinned to the recording moment they were left on. They move with their footage when earlier material is cut. A marker inside a cut is dimmed, and clicking a marker seeks.

## How to get to it (user POV)

- In the editor, zoom in until clip edges are wide enough to grab, then drag an edge.

## Driving it with drive-editor.mjs

- It zooms until `End of clip 1` is the topmost element at its centre, then drags it left by 40 % of the clip's width. It asserts that the saved end moved earlier.
- It scrolls the handle into view and drags right by 80 % of the original width. It asserts the end moved past where it started, and that fewer tokens are cut.

- It presses X and clicks the main section's last clip at 25 %, 50 % and 75 % of its width. It asserts four touching clips and an unchanged edited length (three revisions).
- It presses A, clicks the second piece, and presses Backspace. It asserts that exactly that clip is gone and that more transcript tokens are cut.

## Gotchas

- Touching clips are deliberate blade splits, and `normalize` keeps them. Restore and extending until clips meet still merge.
- In Blade mode, clip edge handles ignore the pointer, so clicks near an edge still split.

- Use drag distances relative to the clip width. A fixed 60 px drag deletes a short first clip.
- After a trim, the moved handle can be scrolled off-screen at a negative x. Call `scrollIntoViewIfNeeded` before measuring it again.
