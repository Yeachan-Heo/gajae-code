### Fixed

- Retry the `local://` migration marker rename for a bounded time on Windows when the native rename is refused before committing by lock contention (`sharing_violation` or `access_denied`), so a brief scanner or indexer hold no longer aborts startup.
