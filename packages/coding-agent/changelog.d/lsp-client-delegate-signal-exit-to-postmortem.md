### Fixed

- Delegated `SIGINT` and `SIGTERM` shutdown in `lsp/client` exclusively to shared `postmortem` cleanup instead of racing `process.exit(0)` ahead of other cleanup hooks, preserving standard `130`/`143` signal exit codes and allowing session flush, terminal restore, and LSP shutdown to complete.
