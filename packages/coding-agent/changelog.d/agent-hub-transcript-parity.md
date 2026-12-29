### Changed

- Agent Hub session transcripts now render from the same shared transcript component builder as the main TUI, covering markdown, thinking, tool cards, diffs, images, notices, background results, IRC, errors, wrapping, and expand/collapse instead of the reduced lookalike rows.
- Agent Hub's Sessions list is ordered newest first with Main pinned, keeps the cursor on the same session as rows arrive, and immediately previews the highlighted session without stale fast-move renders.
- The session view now always shows a main-editor-styled prompt field with explicit read-only states and retained drafts, including sending prompts to idle hosted sessions and steering running sessions.
- Main conversation IRC rows once again display bounded message bodies inline, and Agent Hub session transcripts render incoming and outgoing IRC bodies from each session's point of view.

### Fixed

- Finished and closed sessions settle an unresolved terminal `yield` call into its completed or error state instead of leaving a pending hourglass row, and `yield`/`report_finding` use presentation renderers that do not expose raw JSON arguments.
