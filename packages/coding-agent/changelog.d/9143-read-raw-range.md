### Fixed

- `read` now honors explicit end lines on single bounded raw ranges (`:A-B:raw`, `:raw:A-B`, `:A+C:raw`) across local files, ACP buffers, archives, converted documents, notebooks, internal URLs, and web URLs, returning exactly the requested lines without leading or trailing context while plain `:raw` and open-ended ranges keep their existing behavior. Multi-range raw selectors are exact on routes that support multi-range reads (local files, ACP buffers, archives, internal URLs, and web URLs). by [@snowykr](https://github.com/snowykr)
