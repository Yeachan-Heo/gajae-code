### Fixes

- **Task concurrency** - Background `task()` batches now share one session-tree task pool instead of a per-call semaphore. `task.maxConcurrency` bounds each nesting level across every concurrent call, so nested fan-out stays bounded without children waiting on permits held by their parents. Resumed tasks re-enter at their original depth, cancelled queued tasks are reported as aborted, and live `task.maxConcurrency` changes keep running and queued tasks. (#7995)
