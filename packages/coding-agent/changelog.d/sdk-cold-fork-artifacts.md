### Fixed

- Keep SDK tool output and `artifact://` reads working after a cold-retirement session fork. New operations use the committed fork, while a failed fork keeps the previous artifact owner. Queued output no longer links to artifacts from a different session.
- Keep `move_session` and Task output numbering working after a cold fork. A nested JavaScript `eval` can move the session without waiting on itself or writing large output to the previous directory.
- Preserve queued result cancellation and provider-specific job routing across session moves. Sessions with explicit transcript paths reject moves while Tasks are running or paused. Finish or cancel those Tasks before retrying. Managed sessions can still move with active Tasks.
- Keep JavaScript `eval` bindings after a recursive cell fails on Linux arm64 by limiting the guest stack to 256 KiB there.
