### Fixed

- Recover `_i` intent pseudo-tool-calls from any provider before tool dispatch, and report a missing tool name instead of `Tool _i not found` when the real call cannot be reconstructed (#7465).
