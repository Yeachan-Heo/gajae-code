### Fixed

- The Windows `acl_present` update error now prints a fix that works for SIDs that do not resolve to an account. For an inherited ACE it replaces the directory's permissions with SYSTEM, Administrators and the current user, which also removes unsafe ACEs set on the directory itself. For an explicit SID ACE it removes the SID through the .NET ACL API instead of `icacls /remove`, which exits 1332 for such SIDs. `gjc update` runs only after the fix succeeds.
