### Fixed

- Rebuilding the transcript after compaction no longer replays expired IRC observations into the inline chat. Transcript-only rows now follow the same ledger expiry gate as live rows, and a bounded-ledger eviction retains the observed inline lifetime so an evicted row is not mistaken for a cold-resumed one, while the IRC sidebar keeps the expired observations (#8677).