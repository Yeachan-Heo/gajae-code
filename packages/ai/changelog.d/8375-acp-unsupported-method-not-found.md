### Fixed

- Return JSON-RPC `-32601` (`Method not found`) instead of empty success responses when a Devin or Antigravity ACP agent sends unsupported `fs/*` or `terminal/*` client requests (#8375).
