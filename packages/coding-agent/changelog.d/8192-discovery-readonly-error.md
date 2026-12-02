### Fixed

- `scrubDiscoveryError` now handles read-only errors (e.g., `AbortSignal.timeout` DOMException) without throwing `TypeError`. The function creates a scrubbed copy that preserves the error name and structure, so discovery timeouts are correctly recorded instead of being masked by assignment errors.
