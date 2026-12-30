### Fixes
- Recheck the live Linux artifact counter after syncing the recovery entry. Offline reservation now reports a post-write error instead of returning a stale success if the counter changed during that step.
