### Fixed

- Disable `mcp-only` tool discovery (omitting the unused `search_tool_bm25` schema) when no MCP catalog can reach the session: conventional autoload is off (`enableMcpAutoload: false`, `--no-mcp`), no explicit `--mcp-config` path is given, and no MCP manager is supplied or inherited. Task children inherit the parent's `--no-mcp` setting. `tools.discoveryMode: "all"`, explicit `--mcp-config`, caller-owned and inherited managers, and built-in `search`/`find` tools are unaffected.
