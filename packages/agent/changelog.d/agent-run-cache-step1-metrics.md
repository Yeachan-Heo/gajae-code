### Added

- Expose optional `cache` (`AgentRunCacheSummary`) on `AgentRunSummary` with aggregate `hitRate`, `firstStepInputTokens`, `firstStepCachedInputTokens`, `warmStart`, `warmStartRuns`, and `runs`, and emit corresponding `pi.gen_ai.usage.*` OpenTelemetry span attributes on `invoke_agent`.
