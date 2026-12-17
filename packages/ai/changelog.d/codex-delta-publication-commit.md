### Fixed

- Deliver Codex tool-call argument deltas before tool finalization, preserving event order. Publishing response output commits the attempt: subsequent failures surface through the existing error path instead of silently replaying already-published deltas, which consumers cannot retract. Retries remain available before publication, and complete tool-call salvage is unchanged.
- Suppress queued completion events when cancellation occurs during the final cooperative flush yield.
