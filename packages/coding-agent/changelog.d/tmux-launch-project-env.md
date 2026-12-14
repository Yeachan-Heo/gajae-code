### Fixed

- `gjc --tmux --worktree` now treats the `.env` of the directory it was launched from as a project's, as `gjc --worktree` does without tmux. Its values counted as exported by you, so a provider key in it was used as a credential. They now also reach the worktree session when the tmux server was already running.
