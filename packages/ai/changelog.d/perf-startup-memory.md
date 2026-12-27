### Changed

- Restored `@gajae-code/ai/core` lightweight boundary by fixing internal root-barrel self-imports and extracting lightweight compaction/session helpers from provider SDK modules.
- Freed raw `bundledCatalog` provider slices after extraction in `models.ts`, replaced per-model `Object.defineProperty` cache tags in `enrichModelThinking` with a `WeakMap`, and skipped no-op clones in `applyFinalCodexGpt56ContextCap`.
