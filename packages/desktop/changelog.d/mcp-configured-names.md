### Changed

- Desktop no longer loads native project MCP registrations by default, including HTTP and SSE. User registrations remain available. Enabling `mcp.enableProjectConfig` in global settings opts into project registrations across workspaces.

- MCP connection management now displays configured server names instead of numbered placeholders. Credentials, known secrets and endpoint URLs remain redacted; opaque references still determine control authority independently of displayed labels.
