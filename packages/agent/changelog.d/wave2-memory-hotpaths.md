### Changed

- Extract zero-dependency `@gajae-code/agent-core/intent` leaf for `INTENT_FIELD`, stream and bound large conversation transcripts inside `generateSummary` / `generateTurnPrefixSummary` to avoid multi-copy compaction memory spikes, eliminate duplicate `structuredClone` calls on streaming assistant deltas in `agent-loop`, and cache deeply-frozen plain-JSON digests with SIMD `Bun.hash.xxHash64` acceleration in `PromptPrefixTracker`.
