### Fixed

- When every auto-compaction candidate fails, the error now shows each provider's real failure reason, with credentials and provider URLs scrubbed. Previously any multi-line or escaped-JSON error was replaced with "Credential diagnostic unavailable." (#8216).
