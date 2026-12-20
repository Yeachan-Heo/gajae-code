### Fixed

- A fully stranded contraction after long streaming output no longer leaves the live TUI viewport blank above the pinned editor. The viewport repaints the transcript tail instead of padding to the old frontier, while keeping native scrollback and pre-TUI shell history intact.
