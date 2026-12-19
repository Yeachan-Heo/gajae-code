### Fixed

- Session-index writers recover an empty, ownerless `index.jsonl.lock` directory older than 5 seconds by fencing it with a durable `info/` owner record that blocks paused legacy path-based publishers, instead of spinning their retry budget until the broker liveness guard terminates a healthy broker. Fresh empty locks and non-empty lock directories remain untouched.
