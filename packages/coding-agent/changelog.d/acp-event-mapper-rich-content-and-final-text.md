### Fixed

- Prevented ACP tool-result mapping from appending raw JSON/base64 fallback text to structured `image`, `audio`, `resource_link`, and `resource` blocks or duplicating multi-block text outputs.
- Removed the 4,000-character preview truncation from non-streamed ACP assistant messages (`done`/`message_end`) so replies over 4,000 characters are preserved up to `ACP_FINAL_TEXT_LIMIT` without triggering `divergent` final-text drops.
- Emitted a non-delta `reasoning_summary_end` once as `agent_thought_chunk` when no reasoning deltas were streamed, and normalized JSON-stringified tool arguments during ACP transcript replay.
