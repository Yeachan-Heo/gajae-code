### Added

- Added an optional SearchApi `web_search` provider (Google results). Select it with `providers.webSearch = "searchapi"` or list it in `web_search.fallback`, and set `SEARCHAPI_API_KEY`. It is never picked in `auto`, and provider order and the DuckDuckGo terminal fallback are unchanged.
