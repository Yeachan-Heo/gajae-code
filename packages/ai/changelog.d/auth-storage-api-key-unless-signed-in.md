### Added

- `AuthStorage.setApiKeyUnlessSignedIn` stores a pasted API key (replacing the provider's API-key rows) unless the provider has an active sign-in. The local SQLite store (`replaceApiKeysIfNoSignIn`) checks and writes in one immediate transaction; a broker-backed store cannot order the check with another client's sign-in, so it refuses.
- `AuthStorage.resolveStoredApiKeys` resolves every stored `!command` API key of a provider once, so `getStoredApiKeyUsability` is known for each row.
- `AuthStorage.underCredentialWriteLock` runs a synchronous section while no credential write can commit (the local SQLite store's write lock, `withWriteLock`); a store without one runs it directly.
- `AuthStorage.reloadFresh` reloads after asking a broker-backed store for a fresh snapshot, and `AuthStorage.snapshotBacked` reports whether the store is one.
