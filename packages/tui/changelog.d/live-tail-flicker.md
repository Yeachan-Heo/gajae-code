### Fixed

- Live transcript redraws no longer alternate between blank spacer rows and the transcript tail after rewinding or when a running tool shrinks. The viewport stays stable across repeated frames while native scrollback rows remain unique.
- Parallel tool calls keep their own cards when another message finishes first, without leaving an extra “started” line in the conversation.
