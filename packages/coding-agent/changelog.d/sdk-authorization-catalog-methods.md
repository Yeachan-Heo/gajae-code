### Added

- SDK authorization status now includes each provider's display name, category, registration methods and `desktopHidden` from the provider auth catalog.
- SDK authorization flows now report the prompt's `kind`, built-in providers' prompt text, placeholder, instructions and progress (redacted against known secrets and answers, and bounded), `fallback` for the optional pasted-code alternative to a browser callback, and an `errorCode` with fixed text for failures.

### Changed

- `canEnroll` and `canStoreApiKey` now follow the provider's catalog methods: providers that never read a stored key (such as `openai-codex`, `google-gemini-cli` and `amazon-bedrock`) refuse `auth.apiKey.store`.
- `auth.apiKey.store` checks the key against the provider's models endpoint where the catalog says it validates, and reports `invalid_key`, `network` or `timeout` without storing anything.
- Stored keys and completed sign-ins refresh that provider's models online where they are uncached, instead of an offline refresh of the whole catalog.
- `auth.apiKey.store` reports a provider that answers the key check with anything but success or a refusal (rate limit, server error, unexpected body) as `provider_unavailable`.

### Fixed

- Ollama no longer fails SDK enrollment when its optional key is left empty.
- GitHub Enterprise sign-in no longer fails as an unsafe URL because the entered domain appears in the device URL.
