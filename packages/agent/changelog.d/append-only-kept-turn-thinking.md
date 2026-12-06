### Fixed

- The append-only context log keeps the flag that marks turns kept after a compaction when it copies messages, so the provider still leaves their thinking out of the first request after the compaction.
