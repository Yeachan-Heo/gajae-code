### Fixed

- The Bash shell guardian now exits by itself after a graceful close, so one-shot commands no longer wait out the cleanup deadline before returning.
