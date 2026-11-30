### Fixed

- Fixed `acl_present` remediation hint for inherited ACEs and unresolvable SIDs: use protected owner-only DACL for inherited case and .NET API for explicit SID case that icacls cannot remove (exit 1332).
