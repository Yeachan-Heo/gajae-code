### Performance

- Optimized `canonicalModelPresetRegistryJson()` in `model-preset-registry.ts` by normalizing validated plain objects into sorted key order with insertion sort on small key arrays and delegating final string emission to native `JSON.stringify()`, while preserving exact canonical output and error semantics across all edge cases.
