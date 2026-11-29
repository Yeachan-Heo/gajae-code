### Fixed

- `gjc --mcp-config <path>` now prints a warning naming the symbolic link and the resolved path when the path goes through a link (for example macOS `/tmp` or `$TMPDIR`). Previously the exact-file config was rejected with only the generic "MCP configuration unavailable", and the session started without its servers ([#8140](https://github.com/Yeachan-Heo/gajae-code/issues/8140)).
