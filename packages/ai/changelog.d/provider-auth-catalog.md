### Added

- Added a provider authentication catalog (`getProviderAuthDescriptor`, `listProviderAuthDescriptors`) that states for every supported provider its display name, category and registration methods: sign-in kind, whether a stored key is used (and whether it replaces signed-in accounts), key environment variables, endpoint fields, external credential guidance and keyless local servers.
- Added `validateProviderApiKey`, which checks a key against the same models endpoint the provider's login flow uses and reports a failure as a `ProviderApiKeyCheckError` with a `reason` (`rejected`, `unreachable`, `timeout`, `bad-response`) and the HTTP status, never the provider's response text.

### Changed

- Login instructions and prompts no longer name terminal-only commands (`/login anthropic --manual`, `/login`), and the OpenCode key prompt no longer calls an OpenCode Go key an OpenCode Zen key.
- Added `listEnvApiKeyNames`, which lists every environment variable a provider's key may come from without reading any value.
- Login prompts now carry a `kind` (`secret`, `email`, `code`, `url` or `text`) so a UI can choose the right field for the answer.
