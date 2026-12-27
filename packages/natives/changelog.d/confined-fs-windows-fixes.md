### Fixed

- Windows `astEdit` with `rejectHardLinks` now publishes the staged replacement in one replace-if-exists rename, serializes process `SeSecurityPrivilege` changes across concurrent calls, preserves the source DACL and SACL inheritance protection state, preserves basic attributes such as `HIDDEN` and `SYSTEM`, binds each copied named data stream to the retained target identity, fails closed on EFS-encrypted files rather than staging a replacement that could drop recipient metadata, and macOS replacements preserve extended security attributes such as `com.apple.quarantine`.
