### Fixed

- File-lock operations in a writable project beneath a searchable but unreadable ancestor directory (including macOS privacy-restricted parents) no longer fail with `Failed to snapshot staged file lock: io_error`; staged snapshot I/O errors on macOS still suggest checking directory access (#9069).
