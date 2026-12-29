### Fixed

- Recover session persistence failures on Windows by fsyncing the transcript through a writable handle and skipping unsupported directory fsync (#9005).
