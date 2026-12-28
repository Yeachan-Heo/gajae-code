### Breaking Changes

- `writeModelCacheIfNewer` now returns `boolean | null` instead of `boolean`. Check `=== false` for a superseded refresh, `=== null` for a cache failure (previously `false`), and `=== true` for successful publication.

### Fixed

- A late model discovery that loses publication to a newer refresh no longer returns its obsolete response as current. Only compatible cached results can be reused as stale data.
- The first online cache lookup rechecks ambiguous withdrawals left by older failed refreshes. Offline lookups keep the withdrawal until the original evidence expires or fresh discovery confirms admission. Older clients may refetch a demoted catalog with overlapping withdrawals.
