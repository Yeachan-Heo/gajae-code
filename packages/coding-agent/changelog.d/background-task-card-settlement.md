### Fixed

- Background Task cards whose tool call already returned keep their transcript position instead of moving behind newer messages, and late progress updates settle their completion, failure, cancellation, and partial multi-agent states without duplicate card rows.
- The Task card header now shows success or failure once the card settles instead of always keeping the pending hourglass.
