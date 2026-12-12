### Changed

- Updated the official ACP SDK (`@agentclientprotocol/sdk`) to 1.9.0. Editors and other ACP clients keep speaking ACP v1.
- `gjc --mode acp` now answers a line that is not valid JSON, or not a JSON-RPC message, with a JSON-RPC error. It used to drop the line silently.
- ACP clients that leave out an MCP server's `args`, `env` or `headers` now get that server with an empty list. gjc used to open the session without the server and report nothing. Any other malformed MCP server entry is now rejected with `-32602` instead of being skipped.
