### Fixed

- The Anthropic provider retry loop no longer replays a request whose error carries `x-should-retry: false`. The SDK already stopped on that header, but `isProviderRetryableError` ignored it, so one turn could re-upload the same request several times (#7917).
