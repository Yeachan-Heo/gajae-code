### Changed

- Updated the official ACP SDK (`@agentclientprotocol/sdk`) from 1.3.0 to 2.x. Editors and other ACP clients keep speaking ACP v1.
- `gjc --mode acp` now rejects requests sent before `initialize` with `-32600`, as the protocol requires. Requests sent right after `initialize`, without waiting for its reply, still work.
- `gjc --mode acp` now answers a line that is not valid JSON, or not a JSON-RPC message, with a JSON-RPC error. It used to drop the line silently.
- `gjc --mode acp` now rejects messages without `"jsonrpc": "2.0"` with `-32600`. It used to accept them.
- Any MCP server entry gjc cannot use is now rejected with `-32602`. gjc used to open the session without that server and report nothing.
- `session/fork` with a `cursorId` is now rejected with `-32602`. gjc has no session cursors, and used to ignore the field and fork the whole session.
- The exported ACP modules follow the new SDK: `createAcpConnection` returns the SDK's `AgentConnection`, and `AcpAgent`, `createAcpReverseConnection` and `createAcpClientBridge` take gjc's own `AcpClientPeer` in place of the removed `AgentSideConnection`.

### Fixed

- ACP clients that leave out an MCP server's `args`, `env` or `headers` now get that server with an empty list. gjc used to open the session without it.
- A JSON-RPC batch no longer ends the `gjc --mode acp` process. ACP does not use batches, so gjc answers with `-32600` and keeps serving.
- `gjc --mode acp` now handles messages in the order the client sent them. A cancel sent right after another request could be handled first.
