### Breaking Changes

- `writeModelCacheIfNewer` now returns `boolean | null` instead of `boolean`. Check `=== false` for a superseded refresh, `=== null` for a cache failure (previously `false`), and `=== true` for successful publication.

### Fixed

- A late model discovery that loses publication to a newer refresh no longer returns its obsolete response as current. Only compatible cached results can be reused as stale data.
- The first online cache lookup rechecks ambiguous withdrawals left by older failed refreshes. Offline lookups honor withdrawals while the same-account cache row is fresh. As before, a failed refresh can carry still-fresh withdrawals into a new retry interval; transport repairs do not renew them. Older clients may refetch a demoted catalog with overlapping withdrawals.
