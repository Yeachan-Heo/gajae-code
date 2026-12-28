### Fixed

- Background Task cards whose tool call already returned keep their transcript position instead of moving behind newer messages, and late progress updates settle their completion, failure, cancellation, and partial multi-agent states without duplicate card rows.
- The Task card header now shows success or failure once the card settles instead of always keeping the pending hourglass.
- Late background tool updates are routed as uncorrelated events when their originating invocation is no longer active, so a successor SDK connection never receives predecessor tool data under its own correlation.
