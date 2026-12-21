### Fixed

- Disable `mcp-only` tool discovery (omitting the unused `search_tool_bm25` schema) when no MCP catalog can reach the session: conventional autoload is off (`enableMcpAutoload: false`, `--no-mcp`), no explicit `--mcp-config` path is given, and no MCP manager is supplied or inherited. Task children inherit the parent's `--no-mcp` setting. `tools.discoveryMode: "all"`, explicit `--mcp-config`, caller-owned and inherited managers, and built-in `search`/`find` tools are unaffected.
- Keep `mcp-only` tool discovery when MCP bridge tools are passed inline through `customTools`, so they stay deferred behind `search_tool_bm25` under `--no-mcp`.
- Stop a `move_session` rescope from autoloading the target directory's conventional MCP configs in a `--no-mcp` session.
