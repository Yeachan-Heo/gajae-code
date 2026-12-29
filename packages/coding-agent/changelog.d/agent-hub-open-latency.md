### Fixed

- Opening Agent Hub with Ctrl+S now shows the roster frame immediately while retained-child inventory and transcript previews load asynchronously, instead of blocking on transcript scans.
- Retained-child reconciliation validates only bounded session headers, and large transcripts preview from a growing tail window that loads older history on upward scroll while focusing loads full history; appends and moving leaf ids preserve loaded history and the scrolled viewport, leaf changes recompute from cached entries without rereading unless the leaf is outside the loaded window, unstable or transient reads keep the last preview, and stale reads, session switches, repeated opens, and closing during loading no longer steal focus or leak late UI updates.
