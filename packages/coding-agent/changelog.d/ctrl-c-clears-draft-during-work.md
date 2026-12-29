### Fixed

- `Ctrl+C` (`app.clear`) now clears a focused composer draft (text or pending images) without cancelling running work, queued steers/follow-ups, or retry state; with an empty composer it still aborts the running work, and idle double-press exit is unchanged. Clearing a draft also closes an open autocomplete popup and discards delayed completion results; Escape still cancels autocomplete.
