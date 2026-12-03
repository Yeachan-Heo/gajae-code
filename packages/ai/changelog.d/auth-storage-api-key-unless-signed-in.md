### Added

- `AuthStorage.setApiKeyUnlessSignedIn` stores a pasted API key (replacing the provider's API-key rows) unless the provider has an active sign-in. The local SQLite store (`replaceApiKeysIfNoSignIn`) checks and writes in one immediate transaction; a broker-backed store re-reads its credentials just before the write.
- `AuthStorage.resolveStoredApiKeys` resolves every stored `!command` API key of a provider once, so `getStoredApiKeyUsability` is known for each row.
