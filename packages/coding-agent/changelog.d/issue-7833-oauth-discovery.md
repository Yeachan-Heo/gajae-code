### Fixed

- Built-in OAuth provider discovery, including Qwen Portal, refreshes expired tokens and tokens within the 60-second refresh skew before network discovery. Offline discovery and fresh-cache reuse do not refresh tokens. Refresh failures remain provider-local, and concurrent credential or account changes discard stale discovery results.
