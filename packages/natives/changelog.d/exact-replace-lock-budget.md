### Fixed

- The exact file replacement (`exactReplacePath`, `exactReplaceRetained`) no longer waits without limit for the destination's lock. A holder that keeps it, such as a peer stopped inside a locked transcript append, makes the replacement wait at most about 2 s, after which it fails with the retryable `destination_busy` before renaming anything. On macOS a session transcript write that hits it is a busy transcript, as `transcript_busy` is on Linux: it does not stop the session from saving, and the next write tries again.
