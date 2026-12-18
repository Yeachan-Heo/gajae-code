### Fixed

- Manual compaction now walks to the next candidate model when the provider refuses the summarization call (`Refusal (...)` / provider safety stop) instead of failing compaction on the first refusal, including each selector in an ordered `modelRoles.default` chain. When every candidate refuses, the surfaced failure leads with the first refusal, appends the later candidates' refusals with attempted credential text withheld instead of reporting only the last one (#8204).
- When a fallback compaction candidate cannot resolve credentials (for example during quota backoff), the surfaced failure now keeps the active model's refusal and appends the fallback's credential error instead of replacing the refusal with a credential hint (#8204).
