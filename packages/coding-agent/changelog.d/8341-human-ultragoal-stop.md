### Fixed

- Restrict `/goal drop --force` to human confirmation in a trusted local interactive session. It durably cancels Ultragoal, prevents continuation and requests termination of only the owned execution while preserving audit history without marking the goal complete. SDK clients cannot force a stop.
