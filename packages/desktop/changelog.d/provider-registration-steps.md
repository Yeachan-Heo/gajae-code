### Added
- The Providers dialog groups providers by kind (subscriptions, API keys, cloud platforms, gateways, local servers, search tools), shows their display names, and finds a provider from a typo or abbreviation.
- Each provider shows the setup it needs, step by step: browser, device-code or key-page sign-in (with an optional pasted code), an API key with a show toggle, connection details for gateways and local servers, guidance for credentials that only come from the environment, and whether a local server is running.
- Signed-in accounts and stored keys are listed per provider and can be removed one at a time; Reconnect is now Add account.
- Import sign-ins from Claude Code, Codex or Kiro, and add a ready-made or your own OpenAI- or Anthropic-compatible provider, from the dialog. Removing an account, importing, adding providers and saving an address update the model list right away.
- After a provider connects, Choose a model opens the open conversation's model picker.

### Changed
- Saving a key for a provider you are signed in to first asks before it replaces the sign-in, here and in the terminal.
- Provider errors are shown as fixed, plain sentences instead of provider or exception text.
