### Fixed

- Background Task cards whose tool call already returned keep their transcript position instead of moving behind newer messages, and late progress updates settle their completion, failure, cancellation, and partial multi-agent states without duplicate card rows.
- Task cards keep receiving updates when the same conversation is redrawn. Live headers show the final status, while reopening a session no longer treats a saved launch receipt as proof of success.
- Late background tool updates are routed as uncorrelated events when their originating invocation is no longer active, so a successor SDK connection never receives predecessor tool data under its own correlation.
