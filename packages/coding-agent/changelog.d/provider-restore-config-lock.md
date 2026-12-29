### Fixed

- Restoring a saved session to a different provider while another process holds the `models.yml` lock now reports a retryable model-settings startup message and exits non-zero instead of printing an uncaught exception and writing a crash record.
