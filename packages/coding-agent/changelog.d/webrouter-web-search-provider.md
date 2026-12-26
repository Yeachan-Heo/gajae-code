### Added

- Added an optional keyless WebRouter `web_search` provider. Select it with `providers.webSearch = "webrouter"` or list it in `web_search.fallback`. It needs no API key, only [uv](https://docs.astral.sh/uv/) on `PATH`, and moves on to another search backend when one fails. It is never picked in `auto`, and provider order and the DuckDuckGo terminal fallback are unchanged. Only user/global config can select it; project settings cannot activate it.
