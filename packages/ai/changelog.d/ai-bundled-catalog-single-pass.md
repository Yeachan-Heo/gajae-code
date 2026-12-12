### Performance

- Hydrated bundled `packages/ai` provider catalogs in a single per-provider `applyGeneratedModelPolicies()` batch instead of running redundant `enrichModelThinking()` pre-passes and per-model single-element array allocations, and eliminated duplicate model-id/URL/compat evaluations during thinking policy resolution.
