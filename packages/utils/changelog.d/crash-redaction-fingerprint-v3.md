### Added

- Added crash fingerprint version 3 (`computeCrashFingerprintV3` and `computeHandledErrorFingerprintV3`), which fingerprints crash records with the stricter persistence-time redactor while preserving version 1 and 2 identities for existing records.

### Fixed

- Crash redaction now keeps multiline quoted credentials and unterminated credential tails masked through the end of the input instead of stopping at a diagnostic-looking line.
