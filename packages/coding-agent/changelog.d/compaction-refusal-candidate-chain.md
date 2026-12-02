### Fixed

- Manual compaction now walks to the next candidate model when the provider refuses the summarization call (`Refusal (...)` / provider safety stop) instead of failing compaction on the first refusal. The refusal error stays the surfaced failure when every candidate refuses (#8204).
