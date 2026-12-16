### Fixed

- When sharing a fresh audit blocks new turns after a transcript write error, the TUI reports that persistence is unconfirmed instead of claiming the share failed. Reopening the session can reveal whether the share was saved.
- When `/fresh-audit` and `/compact` overlap, each command removes only its own loader. Escape cancels the most recently started command still running and returns to its normal behavior once both commands finish.
