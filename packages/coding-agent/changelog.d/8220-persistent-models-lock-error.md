### Fixed

- Report persistent `models.yml` lock failures (orphaned transitions, unremovable dead-owner locks, or access-denied lock publication) separately from transient lock contention in model profile edits and provider setup (#8220).
