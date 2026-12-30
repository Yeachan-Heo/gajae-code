### Fixed

- Preserve transcript history when a tool finishes during a foreground resize while reading earlier output, or when the editor changes height across a handoff. Clear stale editor text from the shell prompt. Keep the last user message when closing a split and refresh Windows console dimensions before repainting after an external editor. Keep transient first-paint errors out of scrollback and avoid duplicate returns or skipped wheel steps when the host is slow to acknowledge paging.
