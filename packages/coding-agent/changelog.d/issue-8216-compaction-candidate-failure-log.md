### Fixed

- Every failed auto-compaction candidate now logs `Auto-compaction candidate failed` with its model, a failure category, the provider-reported HTTP status, and the provider's closed-vocabulary diagnostic category and code. The on-screen aggregate scrubs reasons and could collapse each one to "Credential diagnostic unavailable.", leaving no record of why compaction failed. This event never reads or logs provider message text (#8216).
