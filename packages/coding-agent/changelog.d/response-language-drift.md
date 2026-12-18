### Fixed

- Delegated work keeps the user's language on the task card: the `task` tool now asks for `.description` labels in the user's reply language (a language the user asked for, or else the one they write in) and for that language to be named in the shared context (or each assignment), and subagents write their visible notes in the language it names. Subagents skip the top-level response-language rule, so the labels and notes on the parent's task card stayed in English.
