### Added

- `pruneFileLock(path, minAgeMs, companionPath?, timeoutMs?)` removes a lock sidecar, after a companion file such as its holder record, only when the sidecar records an absolute path at which nothing exists, no lock handle holds it, and it was last claimed at least `minAgeMs` ago. Both are removed while holding the sidecar's lock, after rechecking under it that the path still names the locked file and that the recorded file is still gone. It reports `removed`, `held`, `absent`, `recent` or `kept`, or the usual `unavailable`, `timed_out` and `failed`. It is safe only when every process that may acquire the same sidecar makes the post-lock recheck below; one that does not can keep a lock on the removed file. gjc does not call it yet.

### Changed

- `tryAcquireFileLock` checks after locking that the path still names the file it locked, and opens the path again when a prune removed the file in between. With every acquirer making that check, a removal cannot split one lock between two holders; an acquirer from before this change does not make it. Given a `companionPath` (the record a holder writes once locked), it retries a held lock with no such file for about 30 ms, the moment a prune holds the lock before removing the sidecar. A successful acquire refreshes the sidecar's modification time, which a prune reads as its last claim.
