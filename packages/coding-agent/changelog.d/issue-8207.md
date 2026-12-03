### Fixed

- An idle-fenced `session.close` that the broker refuses before sending anything, such as on a dead endpoint, is now published as definitely not applied instead of `operation_failed` with an unknown outcome. Refusals that happen after the close was dispatched still report an unknown outcome (#8207).
