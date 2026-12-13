### Fixed

- A session transcript that grows past the managed per-file cap no longer poisons the session. The rejected rewrite wrote nothing, so it is no longer latched as a persistence failure. `/compact` can now persist the smaller transcript, and the stale error is no longer rethrown later from an unobserved path, where it crashed the process as an unhandled rejection (#8424).
