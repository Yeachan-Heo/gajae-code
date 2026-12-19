### Fixed

- Request streamed function-call arguments on Google Vertex v1 for Gemini 3+ models (excluding Flash-Lite), assembling nested arguments, chunked strings, IDs, and thought signatures before completing each tool call. Handle valueless terminal `[]`/`{}` container markers without losing populated containers, including empty containers and root objects. Preserve opaque call IDs on the native Gemini Developer API along with signatures and call/response order across tool-result round trips. Reject truncated or malformed streamed arguments without emitting a completed tool call (#7188).
