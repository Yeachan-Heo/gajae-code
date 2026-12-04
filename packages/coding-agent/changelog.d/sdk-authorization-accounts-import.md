### Added

- Added secure-local SDK operations to manage stored provider accounts and import credentials from other tools: `auth.accounts.list` lists a provider's accounts by email, organization or the last four characters of a key; `auth.accounts.remove` removes one locally stored account (an account held by an auth broker is refused with `broker_managed`); `auth.import.discover` finds Claude Code, Codex and Kiro CLI credentials without returning them; `auth.import.apply` imports the selected ones only where the provider has no credential yet, checked atomically by the credential store so an existing credential is never updated or replaced (an auth broker without that check reports `unsupported`), and keys are never offered for providers that ignore stored keys.

### Changed

- Credential discovery now accepts an abort signal; aborting it kills a pending macOS keychain read.
