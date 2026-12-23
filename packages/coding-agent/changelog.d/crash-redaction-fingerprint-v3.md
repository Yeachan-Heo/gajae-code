### Fixed

- Crash record loading now verifies persisted crash fingerprints under version 3 and still recovers version 1 and 2 records after redaction changes.
- Crash reports and HTML exports no longer leak multiline quoted credentials or unterminated credential tails when sanitizing crash diagnostics.
