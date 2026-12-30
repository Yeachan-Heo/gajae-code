### Fixed

- Skip height-growth viewport fill on tmux hosts whose resize already pulls history rows, preventing archived rows from being repainted as duplicates after width reflow.
- Flush rows displaced by temporary bottom chrome when stopping after the chrome was closed before its queued render ran.
