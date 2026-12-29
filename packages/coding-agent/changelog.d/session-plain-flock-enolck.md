### Fixed

- Plain transcript appends on Unix retry a transient `flock` resource failure (`ENOLCK`) up to twice. If the inode lock remains unavailable, the append reports `session_transcript_inode_lock_failed:ENOLCK` without writing. Clarification to #8429: freeing space after `ENOSPC` or `EDQUOT` does not guarantee recovery on the next write or `close()`. Repair requires a trusted transcript identity, no intervening changes and the necessary locks. If identity cannot be established, persistence can remain stopped with `session_transcript_repair_unavailable:identity_unavailable`.
