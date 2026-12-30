### Fixed

- Windows `astEdit` with `rejectHardLinks` no longer fails every write with `access_denied`; the staged replacement now uses a POSIX-semantics rename, which can replace the target while its retained handle is open.
- Windows `astEdit` with `rejectHardLinks` keeps the file's integrity label, resource attributes, and central access policy scope when running elevated; previously only audit entries were copied.
