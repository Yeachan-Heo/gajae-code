### Changed

- Updated the official ACP SDK (`@agentclientprotocol/sdk`) from 1.3.0 to 2.x for the Devin and Antigravity providers.
- When the Devin or Antigravity CLI prints a line that is not JSON on stdout, gjc now also answers it with a JSON-RPC error, as the protocol describes. It used to only log the line.

### Fixed

- A Devin or Antigravity CLI killed by a signal is now reported with the signal and its stderr, and the next Devin turn starts a new CLI. Devin used to lose both.
