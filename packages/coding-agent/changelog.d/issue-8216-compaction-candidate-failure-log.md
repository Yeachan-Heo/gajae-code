### Fixed

- Every failed auto-compaction candidate now logs its model and provider reason, (`Auto-compaction candidate failed`), with credential shapes masked. The on-screen aggregate scrubs reasons and could collapse each one to "Credential diagnostic unavailable.", leaving no record of why compaction failed (#8216).
