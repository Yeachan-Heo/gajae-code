### Fixed

- Match the public `gjc.command-error` envelope's `error.code: "daemon_mixed"` (not `error.kind`) in the shell and PowerShell installers so pre-update daemon retirement accepts v0.24.1's all-unconfigured stop failures while still refusing configured, missing, or unknown failures. The legacy status, zero-exit stop, and unconfigured-failure paths also fail closed when daemon owner, lock, or state files exist under the resolved agent directory, covering unreadable or malformed owner state that v0.24.1 reports as `configured: false` / `health: not_configured`.
