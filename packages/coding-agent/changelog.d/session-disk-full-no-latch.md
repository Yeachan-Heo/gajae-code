### Fixed

- A full disk (`ENOSPC`/`EDQUOT`) no longer poisons the session. The failed write is still reported, but it is no longer latched as a persistence failure. The session owes a full rewrite instead. Once space is freed, the next write or `close()` restores a clean transcript, including any line the full disk tore. The stale error is no longer rethrown later from an unobserved path, where it crashed gjc as an unhandled rejection (#8428). If another writer appended to the transcript in the meantime, the repair refuses to replace it rather than dropping that record.
