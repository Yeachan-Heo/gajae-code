### Changed

- Key `convertedContextCache` on stable context tokens instead of per-step config objects, store compact 64-bit message hashes, and stage incremental streaming deltas in `ManagedAttemptTransaction` to avoid O(T^2) full-message cloning during streaming.
- Eliminate redundant per-turn `JSON.stringify` walks in `StablePrefix` and `PromptPrefixTracker` while keeping `#snapshot.tools` deeply frozen and preserving extensible `tool.parameters` views for provider schema symbol stamps.
- Replace root `@gajae-code/ai` barrel imports in `branch-summarization` with direct subpath imports.
