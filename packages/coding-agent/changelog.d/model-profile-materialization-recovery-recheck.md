### Fixed

- Interrupted model-profile materialization recovery now rechecks the durable receipt and target chain before persisting the recovered default, so a newer default write during SDK startup or `switchSession` is not overwritten by a stale recovery chain.
