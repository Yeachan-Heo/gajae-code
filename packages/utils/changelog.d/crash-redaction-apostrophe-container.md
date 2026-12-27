### Fixed

- Crash redaction keeps diagnostics that follow a bracketed credential value containing an apostrophe (`O'Brien`, `users'`, `'tis`, `D'Angelo`), while still hiding text that may remain inside an unterminated quoted value ending at a closing quote and bracket.
