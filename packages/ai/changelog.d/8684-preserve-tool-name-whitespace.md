### Fixed

- Whitespace-padded tool call names (for example `" bash "`) are no longer trimmed and normalized into a different dispatchable tool. Only the Harmony `functions.` namespace prefix is stripped, leaving caller-visible whitespace intact.
