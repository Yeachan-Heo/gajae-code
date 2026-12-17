### Fixed

- Legacy pi extensions are now mirrored into a fresh owner-private temporary directory (POSIX 0700 on Unix, a current-user-only ACL on Windows) that is retained for the extension's process lifetime and reclaimed on exit (including direct process exits) or by `gjc gc`, instead of the fixed, world-readable `<tmp>/gjc-legacy-pi-file`, which another local user could pre-create or link to make gjc run their code. The mirror root identity is re-validated before every write and before import so a replacement directory fails closed
- `gjc gc` reports base-format `<tmp>/gjc-legacy-pi-file` mirror trees left by older versions as report-only, without following symlinks or removing foreign-owned directories, because an older process may still be using them
