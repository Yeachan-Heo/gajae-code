### Fixed

- Disable `mcp-only` tool discovery (omitting the unused `search_tool_bm25` schema) when `enableMcpAutoload` is `false` (`--no-mcp`) and no explicit `--mcp-config` path is provided, while keeping `tools.discoveryMode: "all"`, explicit `--mcp-config`, and built-in `search`/`find` tools intact.
