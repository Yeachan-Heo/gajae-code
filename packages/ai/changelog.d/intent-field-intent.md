### Changed

- Shared the tool-call intent field as `intent` (non-underscore) from the AI layer and added a model-support policy that suppresses it for DeepSeek models so DeepSeek cannot emit it as a standalone pseudo-tool call.
- DSML/Venice intent-label detection now uses the shared `INTENT_FIELD` constant instead of literal `_i` markup.
