### Fixed

- Rebuilding the transcript after compaction no longer replays expired IRC observations into the inline chat. Transcript-only rows now follow the same ledger expiry gate as live rows, while the IRC sidebar keeps the expired observations (#8677).
