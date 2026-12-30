### Fixed

- Wire the neutral per-send provider dispatch hook through OpenAI Responses, Azure Responses, OpenAI Completions, OpenAI Codex (WebSocket and HTTP), pi-native, and Cursor transports, including retries, forced-tool resends, and hookless adapters, so rejected dispatches abort before network I/O and surface as terminal local refusals (#8599).
