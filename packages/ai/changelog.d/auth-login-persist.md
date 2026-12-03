### Added

- `AuthStorage.login` accepts a `persist` option that wraps each credential write the login makes (after its interactive steps), for example to hold a lock just around persistence.
- `AuthStorage.setApiKeyUnlessSignedIn` stores a pasted API key (replacing the provider's API-key rows) unless the provider has an active sign-in. The local SQLite store (`replaceApiKeysIfNoSignIn`) checks and writes in one immediate transaction; a broker-backed store re-reads its credentials just before the write.
