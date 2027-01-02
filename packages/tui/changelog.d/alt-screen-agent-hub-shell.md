### Added

- Add an application-owned alternate-screen shell lifecycle to `TUI`: `enterShell(host)` / `exitShell({ sync })` render a chrome view plus a live per-pane Main viewport with pane-width wrapping, offset cursor and Kitty placement coordinates, pane-local overlays and mouse hit testing, and per-pane scroll viewports. Shell frames never enter native scrollback; exiting restores earlier scrollback, commits Main rows produced while open exactly once in order (including after resize in clipping/Windows mode), and supports synchronous drain for signal/postmortem hooks.
- Add `PaneViewport` and shell-aware terminal scrollback/render tests in `VirtualTerminal`, including Windows mode, pane-width cursor/overlays, Kitty image placement, mouse wheel routing, and synchronous exit drain.
