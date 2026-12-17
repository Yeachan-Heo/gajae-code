### Fixed

- Fixed a startup crash (`Cannot access DEFAULT_MAX_BYTES before initialization`) when a session module loaded the SQLite reader before the streaming output limits.
