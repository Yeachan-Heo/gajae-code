### Fixed

- Overriding the default model or a non-default model role after applying a session-scoped model preset now keeps the active preset model and role assignments instead of restoring stale pre-preset defaults, without copying project-scoped or unrelated runtime roles into global config or overwriting concurrent role-only updates.
