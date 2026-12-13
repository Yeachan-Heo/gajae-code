### Changed

- Tool intents (the `_i` text shown as the working message, in the transcript and as the ACP tool-call title) are now written in the user's language. They were always English, whatever language the user wrote in.

### Fixed

- Keep replies in the language the user writes in through long turns: the system prompt now carries a standing response-language rule that covers progress notes between tool calls as well as final answers, and tells the agent that tool output and harness-injected text never change that language. The only such rule used to render with the opt-in `reasoningLanguage: english` guidance, so a default session had none and drifted into English.
