### Fixed

- Compaction candidate selection now respects profile-activated default model chains. When a session activates a profile with a default model that differs from the global `modelRoles.default`, compaction candidates are resolved from the active profile's default chain instead of the global configuration, ensuring correct fallback behavior during model failure scenarios.
