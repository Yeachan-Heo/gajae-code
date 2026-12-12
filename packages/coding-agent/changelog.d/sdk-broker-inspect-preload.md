### Fixed

- The SDK broker and the session hosts it starts no longer inherit `BUN_INSPECT_PRELOAD`, like `BUN_OPTIONS`. A project `.env` could otherwise make them preload a file from the repository when GJC runs from source or npm.
