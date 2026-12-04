### Changed

- Removed the top-level `validateTierMap(CURATED_TIER_MAP)` call from `autorouting-tier-map.ts` and narrowed its bundled-model import to `@gajae-code/ai/models`, avoiding eager `models.json` parsing and catalog hydration during CLI/SDK module import while running `validateTierMap(CURATED_TIER_MAP)` explicitly in `check:autorouting-map` and the tier-map test suite.
