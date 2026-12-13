### Performance

- Replaced the character-by-character scan in `stripTerminalEraseControls` with an `indexOf("\x1b")` / `indexOf("\x9b")` jump scan and memoized sanitized child rows per top-level `TUI` child by immutable string identity so unchanged transcript lines are not re-scanned on every streaming or keystroke frame.
