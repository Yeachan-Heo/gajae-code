### Fixed

- Codex inline compaction now serializes the live provider context (real agent system prompt, tools, and messages) through the normal Codex request serializer instead of the summarization system prompt, and filters user-authored messages before serialization when rebuilding retained replacement history (#8669).
