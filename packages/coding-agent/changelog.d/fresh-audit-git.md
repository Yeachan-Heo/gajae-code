### Added

- `/fresh-audit` includes Git status and a bounded diff for the audited directory, including staged changes. It reports unavailable Git evidence and excluded submodule working trees. Outside a repository the audit still runs. Working-tree collection requires Git 2.38 or newer.
- The SDK exposes `FreshAuditWorkspaceState`, `collectWorkspaceState`, `hashWorkspaceState`, `assertLocalGitMetadata`, `assertNestedGitStaysLocal`, `leavesWorkspaceVolume`, `redactUnifiedDiff` and `WITHHELD_HUNK_LINE`. Evidence bundles, section hashes and `BuildEvidenceBundleInput` accept `workspace`. Prior audits without this section remain readable.
- Git helpers add `inertWorktreeRead` to `DiffOptions`, `StatusOptions` and `head.sha` options, plus `gitVersionAtLeastInertRead`, `parseGitDirPointer`, `config.entriesOfFile` and `ls.inertGitlinks`. For audit evidence use `collectWorkspaceState`, which also checks repository metadata and directory boundaries.
