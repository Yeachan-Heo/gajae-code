### Fixed

- Every failed auto-compaction candidate now logs `Auto-compaction candidate failed` with its model, a failure category, the HTTP status and the provider error type. The on-screen aggregate scrubs reasons and could collapse each one to "Credential diagnostic unavailable.", leaving no record of why compaction failed. Free-form provider text is never logged (#8216).
