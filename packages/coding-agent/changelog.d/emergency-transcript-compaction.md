### Fixed

- Transcript file size no longer triggers repeated emergency compaction; the 48 MiB transcript floor is removed, matching omp. Other emergency floors (heap, retained memory, provider bytes, image bytes, message count) are unchanged.
- Large image blocks inside tool-result details (for example MCP `rawContent` screenshots) are now persisted as blob references instead of inline base64, so image-heavy sessions no longer grow the transcript toward the managed append cap.
