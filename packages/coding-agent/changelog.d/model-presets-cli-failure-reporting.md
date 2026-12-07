### Fixed

- `gjc models presets refresh`, `pin`, `rollback`, `unpin`, `disable`, and `enable` now report an actionable one-line failure and a non-zero exit code instead of reaching the process-level uncaught handler with a stack trace and a crash record. A corrupt cache state, an unaccepted revision, and an offline refresh are the cases an operator hits precisely while trying to repair the registry, so the recovery commands themselves must not crash.
