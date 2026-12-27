### Fixed

- Codex inline compaction now sends the session's reasoning effort level through the same request serializer as a normal turn (including off and persistent levels), retries transient HTTP/stream failures up to twice with abortable backoff and a capped `Retry-After`, reuses the payload hook result across retries, and discards partial output from failed attempts before falling back to the local summary (#8843).
