### Fixed

- The `gjc` and `gajaessi` launchers scrub `BUN_OPTIONS` and `BUN_INSPECT_PRELOAD` before starting Bun so an inherited preload cannot execute before the source entrypoint runs.
