### Fixed

- Reject reused artifact staging roots, including empty ones, and prevent a second attempt with the same name from finalizing or rolling back another attempt's reserved output. Path-backed staging on Linux requires atomic directory no-replace rename; on unsupported mounts, use a session directory on a filesystem supporting `renameat2(RENAME_NOREPLACE)` and `RENAME_EXCHANGE`.
