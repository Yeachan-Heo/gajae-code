### Fixed

- `/new` no longer fails after interrupting the running turn when an extension queued a steer whose `ownedCompletions` metadata is malformed. Malformed entries are skipped when queued work is settled, as they already were when results are delivered.
