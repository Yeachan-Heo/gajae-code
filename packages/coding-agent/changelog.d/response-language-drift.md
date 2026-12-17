### Changed

- Tool intents (the `_i` text shown as the working message, in the transcript and as the ACP tool-call title) are now written in the user's language. They were always English, whatever language the user wrote in.

### Fixed

- Keep replies in the language the user writes in through long turns: the system prompt now carries a standing response-language rule that covers progress notes between tool calls as well as final answers, and tells the agent that tool output and harness-injected text never change that language. The only such rule used to render with the opt-in `reasoningLanguage: english` guidance, so a default session had none and drifted into English.
- Delegated work keeps the user's language on the task card: the `task` tool now asks for `.description` labels in the user's reply language (a language the user asked for, or else the one they write in) and for that language to be named in the shared context (or each assignment), and subagents write their visible notes in the language it names. Subagents skip the top-level response-language rule, so the labels and notes on the parent's task card stayed in English.
