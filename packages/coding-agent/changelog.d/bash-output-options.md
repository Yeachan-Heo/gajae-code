### Added

- Added a per-call `output` option to the `bash` tool: `match` keeps lines matching a regex, `lines` keeps the last N lines, and `kib` sets the inline budget up to 10 KiB. A malformed `match` regex is resolved before the command runs and matched literally. Omitted output is still saved as an artifact when storage is available.

### Changed

- ACP client-terminal output-view calls request a finite 10 MiB retention cap and report source truncation in the view and artifact semantics instead of asking the client for an unbounded stream.
- The system prompt and `bash` tool description now tell the model to size its first `read` or `bash` call instead of re-reading truncated output, and the `bash` description shows the configured output budget.
