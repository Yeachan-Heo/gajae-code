### Added

- Agent Hub now opens as a persistent alternate-screen shell instead of a modal overlay: a top bar, left Sessions/Jobs/IRC roster, and the live Main TUI (`MainRoot`) in the remaining pane. Main remains interactive for scrolling, input, slash commands, selectors, overlays, approvals, paste, images and copy; selecting another agent switches the right pane while Main stays running underneath. Narrow terminals collapse the roster to a drawer when focused.
- Main approval/input prompts raise a Main attention badge while another agent is shown, without stealing focus or sending hidden keys. Shell entry points (`Ctrl+S`, `/hub`, Jobs, IRC) reuse the active shell, and closing/exiting restores the normal screen while preserving scrollback.
- Update Agent Hub design, keybinding docs, showcase fixture and changelog.

### Fixed

- Wheel input now scrolls focused `TranscriptViewerOverlay` content, keeping Agent Hub shell wheel routing compatible with focused overlays.
