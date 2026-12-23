### Added

- Added an optional TinyFish `web_search` provider. Select it with `providers.webSearch = "tinyfish"` or list it in `web_search.fallback`, and set `TINYFISH_API_KEY`. It requires a user-provided key, is never picked in `auto`, and leaves provider order and the DuckDuckGo terminal fallback unchanged.
