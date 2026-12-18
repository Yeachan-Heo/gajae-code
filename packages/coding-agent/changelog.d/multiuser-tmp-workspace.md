### Fixed

- On multi-user hosts, a bare `gjc` launch from `~` no longer switches into shared `/tmp` (where another account can own `/tmp/.gjc` or `/tmp/gjc-local`). It reuses an existing private `~/tmp`, otherwise creates an owner-only `~/.gjc/workspace` with a uid-scoped temporary fallback. Foreign-owned or inaccessible project `.gjc` directories are treated as absent instead of failing startup with EACCES, and legacy `/tmp/gjc-local` entries owned by another account are ignored rather than migrated or reported unreadable.
