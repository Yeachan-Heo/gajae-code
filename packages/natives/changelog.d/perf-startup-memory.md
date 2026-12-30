### Changed

- Bounded the thread-local `SCOPE_COLOR_CACHE` in `pi-natives` syntax highlighting to 4,096 entries to prevent unbounded memory growth across long multi-language sessions.
