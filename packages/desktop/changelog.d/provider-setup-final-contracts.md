### Added
- A custom OpenAI-compatible provider can use the Chat Completions API (for servers without the Responses API) through a new API format choice.
- A ready-made provider with a saved key says so and can be added or replaced without entering the key again; an optional field replaces the saved key.

### Changed
- Import from Claude Code, Codex or Kiro only adds a sign-in where a provider has none; a provider that already has a key or sign-in keeps it and says so, and an outdated credential broker is named as the reason an import was skipped.
- Removing an account deletes it; an account your credential broker holds has no Remove button and says to remove it on the broker's computer.
- Changing a provider's address while it has a stored key first asks whether to keep that key for the new address. Adding a provider over one whose stored key belongs to another address explains that the key must be removed first and opens its accounts.
- Addresses with a query (`?…`) or a fragment (`#…`) are refused in the form, and provider setup errors (a key the address needs, an address only models.yml can change, a change that could not be confirmed) are shown as plain sentences.
- A sign-in that finishes while provider settings are being saved says it wasn't stored and offers Try again.
- When a provider or address is saved but its models can't be listed yet, the result says why (the server didn't answer, didn't accept the key, lists no models, or the settings don't load) instead of reporting a failure.
