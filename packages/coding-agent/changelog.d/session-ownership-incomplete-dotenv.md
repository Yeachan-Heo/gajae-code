### Fixed

- Fail closed on incomplete project dotenv snapshots across `startupProjectEnvSnapshot()`, `trustedCoordinatorEnv()`, and `dropProjectSuppliedSessionOwnershipOverride()`, preventing an unreadable or non-regular project dotenv layer from leaking `GJC_SESSION_OWNERSHIP` into spawned children (such as `--tmux --worktree` launches) or trusting coordinator environment variables without full provenance.
