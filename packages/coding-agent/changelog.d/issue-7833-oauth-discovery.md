### Fixed

- Built-in OAuth provider discovery, including Qwen Portal, refreshes expired tokens and tokens within the 60-second refresh skew before network discovery. Offline discovery and fresh-cache reuse do not refresh tokens. Refresh failures remain provider-local, and concurrent credential or account changes discard stale discovery results.
- Soft `/credential` account switches also fence in-flight refresh and discovery: a completed refresh cannot overwrite the new session selection, and stale account results cannot reach the model cache or catalog.
- Default startup discovery refreshes expired OAuth credentials on absent or mismatched caches, while matching caches remain usable without refresh. Soft-selected accounts stay pinned across cache-miss credential resolution, including account-specific Codex catalogs.
