### Fixed

- Print mode (`-p`) no longer reports `empty_response` and exits 1 when compaction during the prompt rebuilds the transcript; the turn result is identified by durable session entry IDs instead of a pre-prompt message index or wall-clock timestamps (#7841).
