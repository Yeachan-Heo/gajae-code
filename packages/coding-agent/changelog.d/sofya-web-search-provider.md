### Added

- Added an optional Sofya `web_search` provider. Select it with `providers.webSearch = "sofya"` or list it in `web_search.fallback`, and set `SOFYA_API_KEY` (or store a `sofya` credential). It is never picked in `auto`, and provider order and the DuckDuckGo terminal fallback are unchanged.
