### Changed

- Switched `@gajae-code/agent-core` internal imports from `@gajae-code/ai` to `@gajae-code/ai/core` and extracted SDK-free Codex/provider helpers so remote compaction does not eagerly load the OpenAI or Anthropic SDK runtimes.
