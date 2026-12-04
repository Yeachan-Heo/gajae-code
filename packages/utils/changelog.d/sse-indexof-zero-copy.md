### Changed

- `readSseEvents` now reads directly via `stream.getReader()` with a single `AbortSignal` cancel listener instead of piping through a `TransformStream`, and `SseLineBuffer` scans with native `Uint8Array.prototype.indexOf` using zero-copy chunk subarrays when no partial line is buffered, preserving exact CR, LF, CRLF, byte-budget, and EOF semantics.
