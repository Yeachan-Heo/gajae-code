### Fixed

- Replace un-cancellable `Bun.sleep` calls inside `Promise.race` in `AgentSession.#dispose()` and teardown helpers with cancellable `.unref()` timers so disposed session graphs are immediately GC-eligible instead of pinned for 2 seconds.
- Use `WeakRef` + `FinalizationRegistry` for `ModelRegistry`'s 6-hour background preset refresh timer, call `ui.dispose()` in `InteractiveMode.stop()` and `session-picker`, and stop `SessionManager.#closeSession()` from rewriting read-only migrated transcripts.

### Changed

- Read `control.json` before hashing `state.json`/`state.backup.json` in `model-preset-registry`, populate `acceptedRegistryStatusSnapshot` when disabled, memoize per-provider auth checks in `ModelRegistry.getAvailable()`, and share unmodified finalized bundled `Model` instances across registries.
- Extract zero-dependency `BUILTIN_TOOL_NAMES` and slim CLI fast paths.
- Use progressive 4 KiB chunked header reads in `inspectTranscriptHeaderBounded`, fast-path verified POSIX runtime lock directories and shared in-process owner claims, avoid a redundant second append lock in unbuffered `FileSessionStorageWriter.fsyncSync()`, evict retained materialized and blob buffer caches on compaction commit, and fast-path synchronous streaming `message_update` deltas in `AgentSession.#trackAgentEvent`.
