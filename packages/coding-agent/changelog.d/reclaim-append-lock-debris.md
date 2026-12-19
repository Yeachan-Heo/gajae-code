### Fixed

- On macOS and Linux, releasing session append locks now cleans up the empty files left behind by successful writes instead of accumulating them in `~/.gjc/runtime/append-locks`.
