### Fixed

- An unreadable model preset registry state file no longer blocks startup with "Registry primary cache state is unreadable." GJC serves the signed, fully verified backup copy (keeping its anti-rollback floor) when the primary copy cannot be read, and the next registry refresh moves copies that cannot be read at all aside as `*.unreadable-<timestamp>` and downloads the latest signed revision, so no manual cleanup of `~/.gjc/agent/model-presets` is needed.
