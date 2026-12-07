### Fixed

- `auth.apiKey.store` now refuses a key that the provider check's request header cannot carry (for example one containing a zero-width space or Hangul) with `invalid_key` instead of the generic authorization failure; a check cut short by retirement still reports the generic failure.
