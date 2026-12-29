### Changed

- Defer eager compilation of crash-redaction regular expressions, `node:inspector` loading, and `bun:ffi` / macOS `dlopen` lookups until first use, and deduplicate `.env` reads between directory and environment helpers to reduce CLI startup latency and memory footprint.
