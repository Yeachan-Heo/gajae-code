### Fixed

- Prevent provider replacement from pairing an old stored API key with a new endpoint by pinning legacy unbound credentials to the previous origin before commit.
- Quarantine originless stored keys for `auth: none` keyless OpenAI-compatible providers until they are explicitly rebound, and restore the previous registry and credential quarantine when a staged reload fails during reconciliation.
