### Fixed

- Stopped the repeated "context maintenance" loop on long sessions: transcript file size no longer triggers emergency compaction. Compaction is now token-driven only, matching omp; the 48 MiB transcript floor is removed.
