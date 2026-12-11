### Fixed

- Removed blank gaps above the editor when any streaming tool contracts to its completed result by replaying the compact pinned frame without duplicating native scrollback. Preserved displaced transcript rows when returning from manual history and when terminal height growth follows a compact replay.
- Invalidated compact-replay resize state during terminal handoff so a later resize does not globally erase intervening shell history.
