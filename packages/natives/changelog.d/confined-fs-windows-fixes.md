### Fixed

- Windows `astEdit` with `rejectHardLinks` now publishes the staged replacement in one replace-if-exists rename, serializes process `SeSecurityPrivilege` changes across concurrent calls, preserves the source DACL and SACL inheritance protection state, retains named data streams and EFS encryption, and macOS replacements preserve extended security attributes such as `com.apple.quarantine`.
