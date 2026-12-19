### Fixed

- With `clearOnShrink` explicitly enabled, a contracting pinned frame compacts the live viewport instead of leaving frontier spacer rows. This opt-in replay may erase native terminal scrollback, including pre-TUI/shell history that the application cannot reconstruct; the default keeps the committed frontier and may leave cosmetic gaps.
- Height growth immediately after an opt-in compact replay rebuilds instead of guessing host scrollback pullback. Compact-replay eligibility is cleared on opt-out, manual viewport ownership, transcript replacement, and terminal handoff so a later resize cannot erase intervening shell output.
