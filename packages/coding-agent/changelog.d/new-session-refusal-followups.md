### Fixed

- `/new` no longer fails after interrupting the running turn when an extension queued a steer whose `ownedCompletions` metadata is malformed. Malformed entries are skipped when queued work is settled, as they already were when results are delivered.
- A `/new` that is refused before the new session takes over no longer leaves a queued skill chip on screen for a skill message that was never queued, or for a skill steer the interrupted turn dropped.
