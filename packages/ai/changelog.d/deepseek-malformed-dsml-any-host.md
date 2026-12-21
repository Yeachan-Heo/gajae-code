### Fixed

- DeepSeek models behind any OpenAI-compatible host that does not strip chat-template tokens (for example an `opencodex` provider set to `api: openai-completions`), not only Venice, now report a wrapperless intent invocation leaked into text as `deepseek_malformed_tool_call` instead of ending the turn as a plain `stop`. The detector also matches the legacy `_i` field that resumed sessions still carry, and an intent value that contains a code span. The error code was renamed from `venice_deepseek_malformed_tool_call`. Orphan `</｜DSML｜ parameter>` stripping stays Venice-only.
