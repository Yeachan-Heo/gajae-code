### Changed

- Eliminated quadratic string compaction and per-chunk UTF-8 tail re-truncation in `OutputSink` and `TailBuffer` by replacing eager `MAX_PENDING` joins with bounded logarithmic chunk aggregation (`BoundedChunkAccumulator`) that caps retained fragment references at O(log N), amortizing tail trimming behind a 2x high-water mark chunk queue (`TailChunkQueue`) that materializes the exact tail budget lazily, and reusing already-computed byte and newline counts when sanitization leaves chunks unchanged.
