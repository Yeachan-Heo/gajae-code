### Fixed

- The Windows `acl_present` update error now prints a fix that works for SIDs that do not resolve to an account: an inherited ACE is removed by replacing the directory's permissions with SYSTEM, Administrators and the current user in one `icacls` call, and an explicit SID ACE is removed through the .NET ACL API instead of `icacls /remove`, which exits 1332 for such SIDs.
