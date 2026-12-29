### Fixed

- On Linux, managed session storage now verifies the opened root’s identity and owner-only permissions before recovery cleanup, so replacing the directory during open cannot trigger cleanup in the replacement. A shared recovery root (for example, mode `0755`) is rejected even when its session subdirectory is private.
