### Fixed

- Overriding the default model after applying a session-scoped model preset now keeps the preset's role assignments instead of restoring stale pre-preset role models, without copying project-scoped or unrelated runtime roles into global config or overwriting concurrent role-only updates.
