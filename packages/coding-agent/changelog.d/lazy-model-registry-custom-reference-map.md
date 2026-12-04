### Changed

- Deferred `buildCustomReferenceMap()` in `model-registry.ts` from module evaluation until the first custom-model reference lookup, avoiding eager `models.json` parsing and bundled provider hydration when importing `model-registry.ts`.
