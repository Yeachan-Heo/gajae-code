### Changed

- Manual and automatic compaction pass the live system prompt and tools only to the active session model, so supported Anthropic models can summarize the native conversation server-side. Credential fallbacks use transcript summaries. The remote-compaction health log now reads "Remote compaction failed, falling back to local summarization" for every provider instead of naming OpenAI.
