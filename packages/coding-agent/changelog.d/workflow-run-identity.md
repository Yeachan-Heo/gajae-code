### Changed

- Pass `--expect-activated-at <timestamp>` and `--expect-state-sha256 <digest>` together to `gjc state clear` to guard against a changed run, including one that reused a timestamp. A failed precondition returns status 3 without clearing the run. Success confirms the mode write, not a best-effort display refresh. Ralplan projections carry generation evidence so delayed writes and cancelled activations do not replace a later run.
- Superseded Ultragoal plans report `superseded` rather than successful completion. They cannot supply another goal or count as a completed plan in `/progress` or SDK progress. Malformed retirement markers are treated as unreadable. Use `gjc ultragoal create-goals` to start a new run.
