### Changed

- Hold `TUI`'s global `onDefaultTabWidthChange` subscription via `WeakRef` with self-unsubscription so stopped or abandoned `TUI` instances cannot leak terminals and buffers, capture painted viewport observations in place lazily, and add pure-ASCII no-ESC fast paths in line normalization and sanitization.
