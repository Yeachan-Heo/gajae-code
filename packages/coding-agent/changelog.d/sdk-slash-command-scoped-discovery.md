### Changed

- `loadSlashCommands` now accepts optional `agentDir` and `settings` inputs so SDK callers can scope slash-command discovery to an explicit profile directory and apply the session's provider policy. Omitted options keep the existing ambient agent directory and default settings behavior.
