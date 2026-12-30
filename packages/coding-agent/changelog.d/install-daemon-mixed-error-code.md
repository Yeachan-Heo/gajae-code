### Fixed

- Match the public `gjc.command-error` envelope's `error.code: "daemon_mixed"` (not `error.kind`) in the shell and PowerShell installers so pre-update daemon retirement accepts v0.24.1's all-unconfigured stop failures while still refusing configured, missing, or unknown failures.
