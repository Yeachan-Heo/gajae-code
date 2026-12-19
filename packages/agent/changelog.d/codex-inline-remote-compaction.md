### Fixed

- Remote compaction now works for `openai-codex` models. The ChatGPT Codex backend answers `/codex/responses/compact` with 404, so every Codex compaction silently fell back to a full local summary at high reasoning effort, which took minutes per compaction. It now streams the history to `/codex/responses` with a trailing `compaction_trigger` item, the way codex-rs compacts, and keeps the returned encrypted `compaction` item after the user's own messages.
