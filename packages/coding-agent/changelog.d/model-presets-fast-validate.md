### Performance

- Replaced per-row Zod `safeParse()` validation of `ModelPresetRegistryPresetsSchema` and `retainedPresets` arrays in `model-preset-registry.ts` with an exact-parity handwritten validator, preserving all strict-key, bounds, thinking-range, duplicate-entry, and error-reporting contracts.
