### Fixed

- When a `TUI` that was never disposed is garbage-collected, its default tab-width listener is now removed too. Previously the listener stayed registered until the next tab-width change.
