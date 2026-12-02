### Fixed

- `fetchWithRetry` returns a retryable-status response at once when it carries `x-should-retry: false`, instead of retrying it until `maxAttempts` (#7917).
