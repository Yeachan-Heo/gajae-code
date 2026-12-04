### Added

- SDK `ProviderSetupControls` and the secure-local operations `provider.presets.list`, `provider.preset.add`, `provider.custom.add`, `provider.endpoint.get` and `provider.endpoint.set`: trusted local apps can add provider presets (with a pasted key stored in `agent.db`), add custom OpenAI- or Anthropic-compatible providers, and read or write the endpoint settings of Azure OpenAI, Cloudflare AI Gateway, LiteLLM, LM Studio, Ollama, llama.cpp, vLLM, SGLang, oMLX and Rapid-MLX in `models.yml`. Managed adapters cannot use them. Saving a provider at another address while a key, header or environment key would follow it there needs confirmation (`keepStoredKey: true`). With a credential broker, they refuse a pasted key and ask to confirm any change of a provider's address.

### Changed

- Provider setup (`gjc setup provider`, `/provider add` and the custom-provider wizard) also accepts plain-http base URLs on `localhost.` and IPv4-mapped IPv6 loopback addresses, next to `localhost`, `*.localhost` and loopback addresses as before.
