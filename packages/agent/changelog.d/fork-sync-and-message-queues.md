### Changed

- Reuse immutable inherited messages when synchronizing child-only histories, including after child compaction.
- Drain steering and follow-up queues without copying the pending backlog on each dequeue.
