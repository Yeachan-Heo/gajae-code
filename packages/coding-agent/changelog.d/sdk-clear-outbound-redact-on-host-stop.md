### Fixed

- Clear a session's process-wide outbound redaction entry when its last active or starting `SessionSdkHost` finishes stopping (while fencing stopped-host frame callbacks and latching active redaction onto any live `SessionEventStream`s for that session), preventing unbounded map retention and stale redaction inheritance without exposing withheld replay frames to pending replacement hosts or retained consumers.
