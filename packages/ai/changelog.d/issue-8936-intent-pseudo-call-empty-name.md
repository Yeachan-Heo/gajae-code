### Fixed

- Unresolved `intent` / legacy `_i` pseudo-tool calls keep their original non-empty name instead of being persisted with an empty `function.name`, and OpenAI Completions requests drop any empty or whitespace-only tool call together with its paired tool result, so strict backends no longer reject the replayed session with HTTP 400 (#8936).
