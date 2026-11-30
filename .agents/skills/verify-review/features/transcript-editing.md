# Transcript editing

The transcript on the left is the edit surface. It always shows the full transcript of every recording in the script, one section per recording, with cut words struck through. Cutting words removes their source span, including the pause after the last word. Cuts are non-destructive and can be restored.

## Sub-features

- `transcribe` runs `whisper-cli -ml 1 -sow` with a disfluent prompt, once per source file. The result is cached as `cache/<key>/words.json`.
- `pause-tokens` shows gaps of 0.7 s or more as `⏸ 1.2s` tokens that cut like words.
- `select` works by drag, double-click (one word), and Shift-click (extend).
- `cut` is ⌫ or Delete, and `restore` is R, applied to the selection.
- `undo-redo` is ⌘Z and ⇧⌘Z. Each step is saved as a new project edit revision.
- `sections` heads each recording with its kept time and Move up, Move down, and Remove buttons. A selection never spans two sections.
- `collapse` toggles `Collapse cuts` / `Show cuts`, which turns runs of cut tokens into `N cut words` pills. Clicking a pill selects that run.
- `seek` jumps the preview to a word on click. The playing word carries `data-current`.

## How to get to it (user POV)

- On the review page, click `Edit vN`, or `Open editor` on a project that has recordings but no drafts yet.
- Wait for the spinner "Transcribing with whisper…" to clear. A 5-minute file takes about 10 s on Apple silicon.

## Driving it with drive-editor.mjs

- Tokens are `.ed-transcript [data-s="<section>"][data-i="<index>"]`.
- It drags across spoken tokens 10 to 14 of section 0, presses Backspace, and asserts `data-cut` on both ends, `Saved r1`, and two clips in the main section.
- It double-clicks token 25 and presses Delete, then ⌘Z and ⇧⌘Z, asserting revisions r2 to r4.
- It drags over two of the cut words and presses R, asserting only those are restored (r5).

## Gotchas

- A plain click seeks and clears the selection. Single-word selection needs a double-click.
- Whisper word times can be off by about 0.3 s, so a clip edge from an energy-based cut can look mid-word in the transcript.
- A failed transcription is remembered in memory until the dev server restarts.
