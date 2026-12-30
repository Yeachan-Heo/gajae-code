### Fixed

- Recorded credential backoffs now keep their cause, so compaction can say `usage limit` only when that is what was recorded; successful requests and fresh usage reports clear stale usage-limit blocks while preserving model-scoped blocks and other backoff causes (#8931).
