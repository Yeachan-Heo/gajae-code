### Fixed

- `/provider status` now reports `selected credential unavailable` for a provider whose session pin is unavailable when its models.yml key comes from `apiKeyEnv`. It used to name the env source even though requests refuse that key while the pin is unavailable. Runtime overrides and literal models.yml `apiKey` values are still reported ahead of the pin.
