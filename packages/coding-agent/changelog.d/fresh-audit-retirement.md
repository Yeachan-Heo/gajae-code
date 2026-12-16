### Changed

- **Restart from audit** and the SDK calls `restartFromAuditArtifact` and `restartFromAudit` now allow a saved session with live `ralplan` or `ultragoal` work. They retire only the predecessor runs identified before switching, after the new seed has been saved and verified. A veto or missing receipt closes nothing. An `INSUFFICIENT_EVIDENCE` verdict still prevents restart.
- `RestartFromAuditResult` reports `superseded`, `failed` and optional `cleanupWarning` separately from seed delivery. An unconfirmed run may be newer or lack generation evidence. Inspect it before closing it manually. Reopening the previous session or its successor in the same workspace and trusted profile retries pending verified cleanup without replaying the seed. Missing proof leaves the intent inert.
- If a successor opens with pending cleanup but without a verifiable receipt, the SDK replays a `restart-cleanup` warning to subscribers for that open. The TUI shows it after rebuilding the resumed transcript. This notice stays out of model context.
- A saved warning about unresolved cleanup remains visible but does not make a completed session resumable or prevent continuing unfinished input.
