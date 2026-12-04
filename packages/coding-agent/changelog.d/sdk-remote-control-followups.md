### Fixed

- On Windows, a broker the SDK launches no longer keeps `BUN_OPTIONS` (or, for a source-mode broker, the `PI_COMPILED`/`GJC_COMPILED` markers) when the launch environment spells the name in another case, such as `bun_options` from `setBrokerLaunchEnvironment`. Windows environment names are case-insensitive; on POSIX only the exact names are removed, as before.
- `AgentSession.isSdkRunActive` no longer reports a run as remote when it only takes messages this session produced. An extension message queued while a remote run unwinds carries that run's SDK correlation token; promoted to a run of its own after the remote run ended, it no longer reads as remote input. Remote prompts, and remote steers or follow-ups consumed into a running run, still do.
