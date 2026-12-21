### Fixed

- Repair DeepSeek `_i` intent pseudo-tool-calls in OpenAI-compatible streams: honor `tool_call.index` across parallel calls, merge a standalone `_i` call into an adjacent real call, infer an unambiguous tool from the argument shape, and never emit a generic `Tool _i not found` error (#7465).
