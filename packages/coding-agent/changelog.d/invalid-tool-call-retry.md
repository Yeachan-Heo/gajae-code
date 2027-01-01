### Fixed

- With default retry settings, a turn no longer ends when an OpenAI-compatible server reports `invalid_tool_call` inside the stream before any text, reasoning or tool call arrived. The same request is sent again, up to `retry.maxRetries` times, and then the server's error is shown.
