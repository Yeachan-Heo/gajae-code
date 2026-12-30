### Fixed

- Match the public `gjc.command-error` envelope's `error.code: "daemon_mixed"` (not `error.kind`) in the shell and PowerShell installers so pre-update daemon retirement accepts v0.24.1's all-unconfigured stop failures while still refusing configured, missing, or unknown failures. The legacy status, zero-exit stop, and unconfigured-failure paths also fail closed when daemon owner, lock, or state files under the resolved agent directory do not prove the daemon stopped; a cleanly stopped daemon's state file and an empty Telegram owner registry are accepted.
- Recheck the pending notification-recovery intent while holding the Telegram daemon transition lock before publishing ownership, and verify `--retire-only` retirement under the startup lock so a late start is seen as an owner or refuses publication.
- `install.sh` resolves `GJC_CONFIG_DIR` and `PI_CONFIG_DIR` the same way as `gjc` when the value contains backslash-separated `..` segments.
