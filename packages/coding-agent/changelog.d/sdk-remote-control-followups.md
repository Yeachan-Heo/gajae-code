### Fixed

- On Windows, a broker the SDK launches no longer keeps `BUN_OPTIONS` (or, for a source-mode broker, the `PI_COMPILED`/`GJC_COMPILED` markers) when the launch environment spells the name in another case, such as `bun_options` from `setBrokerLaunchEnvironment`. Windows environment names are case-insensitive; on POSIX only the exact names are removed, as before.
