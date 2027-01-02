### Fixed

- A custom provider with `credential: store` keeps its models after an update when its API key was saved by an older version. The key is bound to the configured `baseUrl` if the saved model list shows that this key already fetched it from that endpoint. This also restores providers that v0.24.2 to v0.24.5 already hid (#9174).
- When a saved API key is still refused for the configured `baseUrl`, `--list-models` and startup name the provider and explain how to restore it, instead of only hiding its models (#9174).
