### Fixed

- Removed the stale early return in bundled catalog hydration (`applyBundledCompatDefaults`) that skipped `applyGeneratedModelPolicies()` (pricing, thinking refresh, name scrubbing, and non-negative cost sanitization) for Anthropic/Bedrock Fable and Mythos rows lacking `compat.toolChoiceSupport`.
