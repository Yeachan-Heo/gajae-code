### Fixed

- On Linux, starring or unstarring a session from the resume picker works again for sessions in an explicit session directory (`--session-dir`). Since the owner-only check before recovery cleanup, it failed with `mode_mismatch` because gjc creates those directories as 0755.
