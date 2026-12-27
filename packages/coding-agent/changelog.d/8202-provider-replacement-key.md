### Fixed

- Prevent provider replacement from pairing an old stored API key with a new endpoint by pinning legacy unbound credentials to the previous origin before commit.
- Keep legacy unbound credentials quarantined across ordinary pinned reloads: a literal configured key suppressed by an active credential pin no longer makes the provider look non-endpoint-owned.
- Quarantine originless stored keys for `auth: none` keyless OpenAI-compatible providers until they are explicitly rebound, and restore the previous registry and credential quarantine when a staged reload fails during reconciliation.
- Treat a provider as endpoint-owned only when its entry configures `baseUrl` or `openaiCompat.baseUrl`, so legacy sign-ins keep resolving against the built-in default origin when a provider block only sets `modelOverrides`, `headers`, `compat`, or `cacheRetention`.
