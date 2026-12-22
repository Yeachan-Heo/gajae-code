### Fixed

- Interrupted model-profile materialization recovery now rechecks the durable receipt and target chain before persisting the recovered default, so a newer default write from another process during SDK startup or `switchSession` is not overwritten by a stale recovery chain.
- Profile recovery respects enabled models and chat capabilities. Returning to an older branch after a completed recovery no longer reapplies the recovered default.
