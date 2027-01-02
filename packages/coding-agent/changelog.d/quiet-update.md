### Changed

- `gjc update` no longer prints internal daemon stop and notification-recovery cleanup reports on a successful run by default. A running daemon that was actually stopped or restarted produces one short line naming it, failures remain visible with their output and exit code, and `--verbose` restores the full detail.
- `gjc daemon stop` no longer prints the compiled-binary reload warning, which only applies to reload and status.
