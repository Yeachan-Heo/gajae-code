### Fixed

- Commands whose write targets cannot be resolved, such as `git merge` and some `python3 -c` scripts, are no longer refused as `.gjc` state changes when the session has no active workflow and no recorded human stop.
