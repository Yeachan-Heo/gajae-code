### Added

- Built-in local Spotlight BM25 scorer (`packages/coding-agent/src/spotlight/bm25.ts`): when `spotlight.enabled` is true and `spotlight.url` is unset, large Bash/search results are ranked in-process with no network or new dependency. A configured URL keeps the existing HTTP scorer and wire format.
- Optional `searchTerms` argument on `bash`, `search`, `find`, and `ast_grep` for Spotlight ranking, present in tool schemas only while Spotlight is enabled so disabled sessions keep byte-identical schemas and prompt cache. It never changes tool execution.
- Ranking context now includes the most recent real user request, weighted above the first request, and ignores synthetic/system-generated user messages.
- Shared BM25 tokenization (`packages/coding-agent/src/utils/bm25.ts`) for paths, camelCase/snake_case identifiers, error codes, numbers, and CJK text, reused by tool discovery.
- Local comparison script `scripts/spotlight-bench.ts` and local session artifact-reopen counter `scripts/spotlight-artifact-reopen.ts`.

### Changed

- Spotlight no longer requires a scorer URL when enabled. With no lexical BM25 signal (no term matches or all scores equal), shaping returns today's output unchanged.
- Updated Spotlight settings descriptions, `docs/spotlight.md`, and Bash/search/find/ast_grep tool docs.

by [@snowykr](https://github.com/snowykr),
