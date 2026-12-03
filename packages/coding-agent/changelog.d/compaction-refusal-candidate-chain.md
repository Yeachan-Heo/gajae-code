### Fixed

- Manual compaction now walks to the next candidate model when the provider refuses the summarization call (`Refusal (...)` / provider safety stop) instead of failing compaction on the first refusal. The refusal error stays the surfaced failure when every candidate refuses (#8204).
- When a fallback compaction candidate cannot resolve credentials (for example during quota backoff), the surfaced failure now keeps the active model's refusal and appends the fallback's credential error instead of replacing the refusal with a credential hint (#8204).
