### Fixed

- Pressing Esc during context compaction now stops the run with one interrupt, suppresses goal/todo and retry continuations, and restores queued input to the editor instead of replaying it. Active goals remain active until explicitly paused or dropped.
- Manual compaction does not restore session inputs already returned to the editor by Esc. New input submitted while cancellation finishes is drained separately from the cancelled batch.
