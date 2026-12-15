### Changed

- `gjc state clear` accepts `--expect-activated-at` and `--expect-state-sha256` to refuse a changed workflow. Ralplan projections carry generation evidence so delayed writes and cancelled activations do not replace a later run.
- Superseded Ultragoal plans report `superseded` rather than successful completion. They cannot supply another goal or count as a completed plan in `/progress` or SDK progress. Malformed retirement markers are treated as unreadable. Use `gjc ultragoal create-goals` to start a new run.
