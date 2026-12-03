### Added

- Anthropic on-demand compaction: `AnthropicOptions.compaction` (and `SimpleStreamOptions.anthropicCompaction`) sends `compaction: {type: "summarize", instructions}` with the `compact-2026-09-04` beta header on that request only, drops the fields the API rejects there (`stop_sequences`, `tool_choice`), returns the `compaction` block text as the response text, and maps `stop_reason: "compaction"` to `stop` instead of failing with "Unhandled stop reason". `supportsAnthropicOnDemandCompaction(modelId)` reports the documented models (Fable, Mythos, Opus 4.6+, Sonnet 4.6+, Haiku 5.5+).
