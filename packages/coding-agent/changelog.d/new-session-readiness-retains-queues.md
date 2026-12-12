### Fixed

- A `/new` that fails before the new session is ready, for example because its local root cannot be prepared, again leaves the current session with its todos and its queued follow-up and next-turn messages, so a retry carries them. Queued work is now reported removed and dropped only when the new session actually takes over, so nothing reported removed can still run. A steer the interrupted turn dropped is still settled as removed, so an SDK client waiting on it is not left pending and the queue display no longer shows it.
