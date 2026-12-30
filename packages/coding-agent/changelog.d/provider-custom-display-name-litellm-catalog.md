### Fixed

- `provider.custom.add` accepts an optional `displayName` (1–120 visible characters) and stores it as the provider's `models.yml` `displayName`, which provider status and TUI pickers read after a reload; replacing a provider without one keeps the existing name. Malformed names fail with `invalid_input`.
- LiteLLM's bundled catalog is now a fallback: once live discovery reports the configured gateway's models, only reported models (plus explicitly configured, runtime, and registry models) are listed instead of merging in bundled ids the gateway does not serve (#8214).
