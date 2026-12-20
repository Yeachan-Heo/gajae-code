### Fixed

- Running/unsettled tool cards stay in the live viewport and only settled transcript rows are committed to native scrollback, so tool output that expands past the viewport and then contracts no longer leaves blank spacer rows above the pinned editor with `clearOnShrink` off.
- Running tool previews are capped to the available transcript rows so transient streaming output cannot cross the scrollback frontier, while `clearOnShrink` remains the opt-in for remaining contraction compaction.
- Settlement state propagates through transcript containers and wrapper panes so nested live tool components keep the live-tail path active.
