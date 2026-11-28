# Transcript editing

The transcript on the left is the edit surface. Cutting words removes their source span, including the pause after the last word. Cuts are non-destructive and can be restored.

## Sub-features

- `transcribe` runs `whisper-cli -ml 1 -sow` with a disfluent prompt, once per source file. The result is cached as `cache/<key>/words.json`.
- `pause-tokens` shows gaps of 0.7 s or more as `⏸ 1.2s` tokens that cut like words.
- `select` works by drag, double-click (one word), and Shift-click (extend).
- `cut` is ⌫ or Delete, and `restore` is R, applied to the selection.
- `undo-redo` is ⌘Z and ⇧⌘Z. Each step is saved as a new EDL revision.
- `collapse` toggles `Collapse cuts` / `Show cuts`, which turns runs of cut tokens into `N cut words` pills. Clicking a pill selects that run.
- `seek` jumps the preview to a word on click. The playing word carries `data-current`.

## How to get to it (user POV)

- On the review page, click `Edit vN`.
- Wait for the spinner "Transcribing with whisper…" to clear. A 5-minute file takes about 10 s on Apple silicon.

## Driving it with drive-editor.mjs

- It drags across spoken tokens 10 to 14, presses Backspace, and asserts `data-cut` on both ends, `Saved r1`, and two clips in the saved EDL.
- It double-clicks token 25 and presses Delete, then ⌘Z and ⇧⌘Z, asserting revisions r2 to r4.
- It drags over two of the cut words and presses R, asserting only those are restored (r5).

## Gotchas

- A plain click seeks and clears the selection. Single-word selection needs a double-click.
- Whisper word times can be off by about 0.3 s, so a clip edge from an energy-based cut can look mid-word in the transcript.
- A failed transcription is remembered in memory until the dev server restarts.
