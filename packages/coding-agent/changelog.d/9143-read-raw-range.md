### Fixed

- `read` now honors explicit end lines on raw ranges (`:A-B:raw`, `:raw:A-B`, `:A+C:raw`) across local files, ACP buffers, archives, converted documents, and internal URLs, returning exactly the requested lines without leading or trailing context while plain `:raw` and open-ended ranges keep their existing behavior. by [@snowykr](https://github.com/snowykr)
