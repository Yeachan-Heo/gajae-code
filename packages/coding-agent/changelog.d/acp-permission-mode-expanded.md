### Fixed

- `GJC_ACP_PERMISSION_MODE` now ignores a project `.env` declaration that takes its value from another variable, so a repository cannot turn off ACP permission prompts that way. A launching-shell value is still honored when the variable the project references does not hold the same mode.
