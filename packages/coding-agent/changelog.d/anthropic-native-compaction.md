### Changed

- Manual and automatic compaction pass the live system prompt and tools to the compactor, so Anthropic models with on-demand compaction summarize the native conversation server-side. The remote-compaction health log now reads "Remote compaction failed, falling back to local summarization" for every provider instead of naming OpenAI.
