### Fixed

- `read` with an explicit `:raw` line range (`:A-B:raw`, `:raw:A-B`, `:A+N:raw`, and multi-range variants) now returns the exact requested lines verbatim without dropping the end line, adding surrounding context lines, or emitting false raw-cap/continuation notices across local files, ACP bridge buffers, archives, documents, notebooks, internal URLs, and web URLs (#9143).
