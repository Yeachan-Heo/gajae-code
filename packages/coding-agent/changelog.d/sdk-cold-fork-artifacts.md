### Fixed

- Keep SDK tool output and `artifact://` reads working after a cold-retirement session fork. New operations use the committed fork, while a failed fork keeps the previous artifact owner. Queued output and `job` snapshots no longer link to artifacts from a different session or a replaced store.
- Invalidate cached URL references and pending tool approvals when the session replaces its output store. Selective Stop still works for queued results from the same transcript. After a move, extension file reads resolve relative to the new working directory without expanding their original grants.
- Restore the original in-memory outputs after a failed handoff. Child jobs using a shared manager stop advertising links when their own output store changes.
- Recheck Task output numbers when returning to a previous store, and stop writing results to retired explicit paths.
- Keep `move_session` and Task output numbering working after a cold fork. A nested JavaScript `eval` can move the session without waiting on itself or writing large output to the previous directory.
- Preserve background Bash output, Monitor ownership and provider-specific job routing across session moves. New explicit `local://` directories start private so moving them into managed storage does not break artifact publication.
- Sessions with explicit transcript paths reject moves while Tasks are running, paused or queued. Finish or cancel those Tasks before retrying. After a successful move, finished Tasks tied to the old explicit path can no longer resume. Managed sessions can still move with active Tasks.
- Keep JavaScript `eval` bindings after a recursive cell fails on Linux arm64 by limiting the guest stack to 256 KiB there.
