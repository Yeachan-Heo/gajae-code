### Added

- Expose optional `cache` (`AgentRunCacheSummary`) on `AgentRunSummary` with aggregate `hitRate`, `firstStepInputTokens`, `firstStepCachedInputTokens`, `warmStart`, `warmStartRuns`, `runs`, and `partial`, and emit corresponding `pi.gen_ai.usage.*` OpenTelemetry span attributes on `invoke_agent`. `runs` counts the constituent runs that carry cache detail; when aggregation also folds in legacy summaries without it, `partial` is true and `hitRate` still covers every input.
