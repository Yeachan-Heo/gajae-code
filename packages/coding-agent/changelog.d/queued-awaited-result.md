### Added

- Embedded hosts can observe `onQueuedAwaitedResult` and check `queuedAwaitedResultGeneration` to distinguish an awaited outcome that Stop can still discard from unfinished work, formatting, or a delivery already in progress. `discardQueuedAwaitedResult(generation)` drops just those awaited results without cancelling unrelated deliveries.
