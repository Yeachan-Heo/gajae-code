### Changed

- **Emergency compaction triggers**: Removed transcript file size as an emergency compaction trigger to match omp design. omp's compaction is token-driven only; transcript file growth is managed out-of-band via idle-session garbage collection (`omp gc --strip`). Removes the 48MiB transcript file emergency floor, baseline tracking, and 1.5x retry threshold logic.

- **Auto-compaction event context**: Simplified emergency reason presentation in auto_compaction_start event (now only heap, retainedMemory, providerBytes, imageBytes, messageCount).
