### Added

- Added `confinedOpenRead`, `confinedWriteFileAtomic`, `confinedUnlink`, and `confinedMkdirAll`, which access a path beneath a root through an `openat(..., O_NOFOLLOW)` walk so a symlink below the root fails the operation instead of redirecting it. Each helper takes the root's pinned `"<dev>:<ino>"` identity and rejects an opened root that no longer matches it. Unix only; other platforms throw `confine:unsupported`.
- Added a `rejectHardLinks` option to `grep`, `astGrep`, and `astEdit` that skips a regular file whose opened inode has more than one hard link, for walks confined beneath a root.
- Added `confinedSandboxKill`, which kills every process of the current user running under a Seatbelt profile that grants one directory but not another, found with `sandbox_check`, so a confined shell's detached processes can be ended (macOS; elsewhere it returns zero).
