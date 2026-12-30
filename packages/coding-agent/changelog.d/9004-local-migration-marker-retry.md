### Fixed

- Retry the `local://` migration marker rename during async initialization for a bounded time on Windows when the native rename is refused before committing with `sharing_violation`, so a brief scanner or indexer hold no longer aborts startup. The synchronous fallback and generic `access_denied` refusals still fail fast.
