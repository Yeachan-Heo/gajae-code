### Fixed

- Successful `irc` send tool calls now leave only their linked incoming/reply IRC observation blocks when those blocks are actually present in the same transcript, while failures, partial deliveries, unknown recipients, aborts, `op="list"`, pending sends, evicted blocks, and resumed transcripts without the lower block keep the visible card; the model-facing tool result is unchanged.
