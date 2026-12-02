### Added

- Added `AuthStorage.importCredentialIfProviderEmpty`, which imports a credential only when the provider has no credential row at all, checked in the same store transaction as the insert. Auth brokers serve it as `POST /v1/credential/if-provider-empty`; against an older broker it throws `CredentialImportUnsupportedError` rather than using the identity-updating if-absent route.
