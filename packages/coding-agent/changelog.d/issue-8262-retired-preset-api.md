### Fixed

- Signed model preset registry revisions that still carry `google-gemini-cli` rows load again. The rows stay valid for signature and digest verification and are dropped from the loaded presets. Previously the cache read as corrupt ("Registry primary cache state is unreadable.") and every registry profile was unavailable (#8262). A cache refresh also drops superseded generations that carry the retired API (unless pinned or active), so a stable client that shares the agent directory can still read the cache.
