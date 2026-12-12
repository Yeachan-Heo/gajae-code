### Changed

- Updated the official ACP SDK (`@agentclientprotocol/sdk`) to 1.9.0. Editors and other ACP clients keep speaking ACP v1.
- `gjc --mode acp` now answers a line that is not valid JSON, or not a JSON-RPC message, with a JSON-RPC error. It used to drop the line silently.
