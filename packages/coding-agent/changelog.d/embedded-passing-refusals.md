### Added
- Export `isTranscriptBusy` and `SessionOwnershipError` from the SDK, so an embedder can tell a write that was refused without writing and without stopping the session (a busy transcript, or an owners directory that failed its safety check) from one that needs a reopen.
