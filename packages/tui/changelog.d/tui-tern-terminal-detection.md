### Added

- Recognize `TERM_PROGRAM=tern` as the kitty-compatible terminal profile in `detectTerminalId` (covering SSH or wrapper environments where `KITTY_WINDOW_ID` is absent) while keeping existing multiplexer and embedder capability guards unchanged.
