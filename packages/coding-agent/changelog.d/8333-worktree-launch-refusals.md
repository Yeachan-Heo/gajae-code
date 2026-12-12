### Fixed

- `gjc -w` and `gjc --worktree` now print a single actionable message when the worktree is in use or Git does not ignore its directory. Both refusals still exit with status 1 and no longer record a crash.
