### Added

- SDK prompt revisions (`reviseSession`) now accept host-owned `onPreflightAcceptCommit` and `onRunAccepted` callbacks through `SdkRevisionRuntimeOptions`, forwarding them to prompt admission and run acceptance without exposing them to request input. A competing turn that arrives while the commit callback is pending refuses the edit without rolling back that turn.
- `getEmbeddedPromptRevision` exposes neighboring answered prompt revisions without changing the active branch. Projection and selection resolve the same remembered continuation.
