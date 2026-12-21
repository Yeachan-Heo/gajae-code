### Fixed

- A `deepseek_malformed_tool_call` completion now gets the one-shot retry for every provider, not only Venice. When the rejected attempt had already streamed prose or reasoning before the leaked markup, it is closed as an empty `aborted` message before the retry, as a GPT-5 Harmony leak is, so the retry still runs instead of the turn ending silently.
