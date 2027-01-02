### Fixed

- A custom provider with `credential: store` keeps its models after an update when its API key was saved by an older version. The key is bound once to the configured `baseUrl`. Installs where v0.24.2 to v0.24.5 already hid the provider recover if their saved model list came from that endpoint before the update (#9174).
- When a saved API key is still refused for the configured `baseUrl`, `--list-models` and startup name the provider and explain how to restore it, instead of only hiding its models (#9174).
