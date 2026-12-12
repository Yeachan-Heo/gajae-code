### Fixed

- Reject header-incompatible API keys (C0/C1 control characters and non-Latin-1 characters such as zero-width spaces or Hangul) — both literal values and environment-name references whose resolved values are malformed — as `invalid_input` in `provider.preset.add` and `provider.custom.add` before probing discovery endpoints or writing credentials and `models.yml`, and enforce the same header-compatibility invariant when resolving saved API key credentials.
