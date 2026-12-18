### Fixed

- Session-index writers reclaim an empty, ownerless `index.jsonl.lock` directory older than 5 seconds instead of spinning their retry budget until the broker liveness guard terminates a healthy broker. Non-empty lock directories remain untouched.
