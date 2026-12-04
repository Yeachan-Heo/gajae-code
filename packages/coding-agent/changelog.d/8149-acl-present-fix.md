### Fixed

- The Windows `acl_present` update error now prints a fix that works for SIDs that do not resolve to an account. For an inherited ACE it removes, from the install directory, every write grant held by anyone other than SYSTEM, Administrators and the current user, whether inherited or set on the directory, and keeps every other permission. It refuses to change a volume root. For an explicit SID ACE it removes the SID through the .NET ACL API instead of `icacls /remove`, which exits 1332 for such SIDs. `gjc update` runs only after the fix succeeds.
