### Fixed

- Resuming a session that was started with `--model` keeps that model while restoring the configured default model preset and its role overrides, instead of dropping the preset.
- A session model choice now keeps its model while the global default preset still supplies its roles, for startup resume, `/resume`, and embedded sessions.
