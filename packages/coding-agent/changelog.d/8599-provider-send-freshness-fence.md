### Fixed

- Fence catalog-owned provider sends at the transport boundary so a pending or failed model-configuration commit or a superseded model row refuses the send with `model_unavailable` instead of reaching the previous endpoint, and treat that refusal as terminal across retries, fallback, compaction, handoff, branch summaries, and side turns (#8599).
