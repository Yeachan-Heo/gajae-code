### Changed

- Sessions whose active tools are limited to read-only observation tools now receive a compaction reminder from their second compaction onward (including after session reopen) to return the result now and list what remains unchecked, instead of re-reading lines they already checked and compacting again before returning; mutation-capable, custom, and MCP tools keep a session out of that read-only classification (#8784).
