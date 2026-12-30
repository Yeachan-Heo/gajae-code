### Added

- Added native macOS/POSIX process start-time (`Process.startTimeUtcMs`, `Process.startTimeUtcLstart`), fork-safe own-PID `Process.fromPid` cache, and `hostMachineUuid` (`gethostuuid(2)`) bindings in `pi-shell` / `pi-natives`.
- Added native `putResidentCacheBlob`, `removeTreeNoFollow`, and `sweepResidentCacheRoot` resident-cache helpers in `pi-natives`.
- Added zero-DOM streaming SHA-256 + Rayon parallel `verifyRegistryStateBytes` in `pi-natives` for model-preset registry verification.

### Changed

- Added macOS no-mutation fast path in `path_identity::apply_authority` to skip redundant `fchmod`/`acl_set_fd` syscalls when permissions and ACL state already satisfy policy.
