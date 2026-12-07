### Fixed

- An unreadable or unparseable model-preset registry state file (`.gjc/agent/model-presets/state.json`) no longer blocks startup. The registry falls back to a verified backup copy when available, or uses an empty state with builtin presets. The background refresh then repairs the state automatically by fetching the latest signed registry revision. This allows users to recover from corrupted registry cache without manually deleting files. Anti-rollback protection, signature verification, and highest-seen-revision floor checks remain strict for all refresh and write operations.
