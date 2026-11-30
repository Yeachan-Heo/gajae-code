### Fixed

- `/clear`, `/new`, `/drop` and `/exit` no longer wait behind an input extension that is still processing an earlier message. They used to hang until that call returned or timed out, so `/clear` could not cancel a pending `ooo interview` answer. Messages still queued behind that call are discarded once the context is cleared: they no longer reach input extensions and are handed back with a warning.
