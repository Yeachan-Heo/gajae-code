### Fixed

- Windows `astEdit` with `rejectHardLinks` now publishes the staged replacement in one replace-if-exists rename, serializes process `SeSecurityPrivilege` changes across concurrent calls, and preserves the source DACL's inheritance protection state.
