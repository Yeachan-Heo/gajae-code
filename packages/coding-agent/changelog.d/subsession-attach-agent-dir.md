### Fixed

- `gjc attach` accepts `--agent-dir <dir>` and generated `subsession` attach commands include the parent's agent-directory scope, so attaching from a separately launched terminal selects the child's broker under a custom `GJC_CODING_AGENT_DIR`. Restore the SDK documentation limitation that hosted children cannot delegate through `subsession`.
