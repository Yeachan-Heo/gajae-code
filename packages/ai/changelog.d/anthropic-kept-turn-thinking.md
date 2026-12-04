### Added

- `markThinkingPrefixInvalidated`, `isThinkingPrefixInvalidated` and `carryThinkingPrefixInvalidated` let a caller flag an assistant message whose thinking was signed over a conversation prefix that was replaced. The Anthropic provider drops native thinking and redacted thinking from flagged messages when building the request, unless the endpoint never signs thinking (DeepSeek, Z.AI). Other providers and unflagged messages are converted exactly as before.
