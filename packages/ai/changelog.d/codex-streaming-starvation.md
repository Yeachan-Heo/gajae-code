### Fixed

- Codex provider event flushing and direct delta publication are now cooperative, yielding periodically and observing aborts so timers and other concurrent work make progress during long streaming responses (#8127)
