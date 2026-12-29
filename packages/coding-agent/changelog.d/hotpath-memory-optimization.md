### Changed

- Eliminate eager `@gajae-code/natives` and root barrel imports from cold CLI startup paths, batch `runBashPreflight` into a single worker, and parallelize `--smoke-test` checks (`main.ts` cold import loads zero native addons/SDKs with ~60 MB lower RSS).
- Optimize `model-preset-registry` with single-pass fail-closed SHA-256 file snapshots and content-addressed verification caching, add cooldown/deferral to `sweepResidentCacheRoot`, raise `TEXT_EXTERNALIZE_THRESHOLD` to 16 KiB (keeping binary/image threshold at 1 KiB), and streamline `SessionManager` resume inspection, cold-spill serialization, disposable sidecar cleanup, and lightweight branch metadata queries.
- Optimize `CustomEditor`, `InputController`, `mermaid-cache` (128-entry cap), and `ToolExecutionComponent` (replacing `render(10_000)` projection with independent 64-bit semantic digests for `#args` and `#result`).
- Replace `AgentSession.#displayTokenCache` `JSON.stringify` heap retention with zero-allocation structural hashing, strip bloated `toolResult.details` in `convertToLlm`, and fix multi-file early-return bounding in `boundEditSnapshotFields`.
