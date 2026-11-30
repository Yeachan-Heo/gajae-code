### Changed
- `createEmbeddedAgentSession` now claims the session it opens or creates under its `owner` surface (default `sdk`), as `createAgentSession` does for a manager it builds, so other processes' held-session warnings name the embedding (for example `the Gajae Code app (pid N)`). A session another process holds throws `SessionHeldError` before anything is written. `forkEmbeddedSession` takes the same `owner` for the copy it creates and still reads its source in place without claiming it, and `deleteEmbeddedSession` claims a managed transcript under `owner` for the delete.

### Added
- Export Continue here for embedders: `checkSessionHandover` tells whether a held session's holder is a host the SDK broker launched, and `handOverSession` closes that host between turns and claims the session for the caller (with `resolveSessionOwnership` to name the caller's surface).
