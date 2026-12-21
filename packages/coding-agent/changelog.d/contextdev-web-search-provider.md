### Added

- Added an optional Context.dev `web_search` provider. Select it with `providers.webSearch = "contextdev"` or list it in `web_search.fallback`, and set `CONTEXT_DEV_API_KEY`. It requires a user-provided key, is never picked in `auto`, and leaves provider order and the DuckDuckGo terminal fallback unchanged.
