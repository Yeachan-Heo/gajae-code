### Fixed

- Forward `onProviderDispatch` through compaction summaries, handoff, branch summaries, and remote compaction sends, preserving local refusal provenance and treating refused dispatches as terminal instead of retrying or falling back (#8599).
