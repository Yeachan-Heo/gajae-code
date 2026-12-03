### Fixed

- `SqliteAuthCredentialStore.open` now closes the database when schema setup fails (for example on a read-only database), instead of leaving the file open for the rest of the process (#8074).
