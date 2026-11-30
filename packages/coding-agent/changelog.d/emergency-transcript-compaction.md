### Fixed

- Stopped the repeated "context maintenance" loop on long sessions: transcript file size no longer triggers emergency compaction. The 48 MiB transcript floor is removed; other emergency floors (heap, retained memory, provider bytes, image bytes, message count) remain unchanged, matching omp.
