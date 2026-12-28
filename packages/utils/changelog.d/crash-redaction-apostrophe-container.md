### Fixed

- Crash redaction keeps diagnostics that follow a bracketed credential value containing an apostrophe (`O'Brien`, `users'`, `'tis`, `D'Angelo`), without extending a closed credential container over following text or masking a YAML block-scalar header. New crash records use fingerprint version 6; existing records remain verifiable with their original fingerprint versions.
