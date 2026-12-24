### Fixed

- Fixed a turn stopping silently when context maintenance (pruning, compaction or model promotion) ran between its tool calls while an awaited background job was still running. The turn now resumes, and transient provider errors in such a turn are retried again.
- Fixed SDK steers and follow-ups staying queued until the job finished when the session was idle and waiting for an awaited job.
- Fixed an SDK prompt staying `in_flight` after its turn could not resume from context maintenance. The run now ends with a terminal, also when the prompt deadline expires or the submitting client has disconnected.
