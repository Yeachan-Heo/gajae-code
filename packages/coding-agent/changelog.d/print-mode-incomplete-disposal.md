### Fixed

- Headless print mode (`gjc -p`) no longer exits with code 1 after successfully printing output when session disposal times out waiting for coordinator persistence to complete. The exit status now reflects the actual run outcome (0 for success) instead of being overridden by an incomplete-disposal error that occurs after the final answer has been written to stdout. If persistence is still pending after the caller deadline expires, a warning is printed to stderr and the disposal completion is awaited asynchronously to avoid silently dropping data.
