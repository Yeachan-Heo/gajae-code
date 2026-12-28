### Fixed

- Restoring evicted tool output now checks the original bytes and preserves leading byte-order marks. Inspection and restoration reject reads when the session changes or loses artifact access.
