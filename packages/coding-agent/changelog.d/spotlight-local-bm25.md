### Added

- Built-in local Spotlight BM25 scorer (`packages/coding-agent/src/spotlight/bm25.ts`): when `spotlight.enabled` is true and `spotlight.url` is unset, large Bash/search results are ranked in-process with no network or new dependency. A configured URL keeps the existing HTTP scorer and wire format.
- Optional `searchTerms` argument on `bash`, `search`, `find`, and `ast_grep` for Spotlight ranking, present in tool schemas only while Spotlight is enabled so disabled sessions keep byte-identical schemas and prompt cache. It never changes tool execution.
- Ranking context now includes the most recent real user request, weighted above the first request, and ignores synthetic/system-generated user messages.
- Shared BM25 tokenization (`packages/coding-agent/src/utils/bm25.ts`) for paths, camelCase/snake_case identifiers, error codes, numbers, and CJK text, reused by tool discovery.
- Local comparison script `scripts/spotlight-bench.ts` and local session artifact-reopen counter `scripts/spotlight-artifact-reopen.ts`.
- Explicit opt-in `spotlight.decision.*` fallback runs only when local BM25 has no signal on large outputs, with bounded blocks, token/request/time caps, existing credentials/redaction, local-only decision metadata, and fail-closed behavior.
- Held-out real-tool replay samples (including captured syslog, JSONL, nginx access, Android logcat, and CSV metric logs) and the one-command live off/on runner (smoke/full/resume/token cap) with fake-server harness tests; fixed scenarios and thresholds remain unchanged.
- Detailed local Spotlight skip/decision metadata attached to shaped-tool results with every emitted stage/reason enumerated in `SpotlightSkipReason`, plus print-mode session startup `spotlight-state` proof for live runs.

### Changed

- Spotlight is now enabled by default (`spotlight.enabled: true`); turn it off in `/settings` under Tools or set `spotlight.enabled: false` in global config. The decision-model fallback (`spotlight.decision.enabled`) and experimental lossy log preview (`spotlight.preview.lossy`) remain off by default.
- Spotlight no longer requires a scorer URL when enabled. With no lexical BM25 signal (no term matches or all scores equal), shaping returns today's output unchanged.
- Updated Spotlight settings descriptions, `docs/spotlight.md`, and Bash/search/find/ast_grep tool docs.

### Fixed

- Successful HTTP 2xx/3xx status lines no longer force Bash output to be kept; process exit/status lines and 4xx/5xx statuses remain protected.
- Deferred and already-loaded `bash`, `search`, `find`, and `ast_grep` tool schemas now expose `searchTerms` consistently while Spotlight is enabled without changing disabled schemas, and local BM25 refuses results above its 10,000-candidate bound to keep today's output.
- Grouped search headings now follow their selected content lines instead of crowding out the best-ranked match, and enumerative/list-all requests skip Spotlight shaping entirely.
- Malformed `spotlight.decision.*` values (including non-string model and non-finite timeout), non-string `spotlight.url`, non-numeric `spotlight.timeoutMs`/`spotlight.minBytes`, malformed or null Spotlight feature switches, and invalid log-preview/redaction states fail closed with accurate local metadata; ACP client-terminal Bash shares exhaustive count/list projection, pageable Bash projections preserve original totals and reserve inline notice budgets (including pending notices in `tokensBefore`), and the opt-in decision fallback prioritizes query-matching lines inside a selected block.
- Bash Spotlight artifacts and rendered shaped lines use the same line-preserving secret masker as Search with both local BM25 and HTTP/decision scorers; completion-time redaction reload failures are classified as `redaction-failed`, exhaustive Bash artifacts/projections are masked, and malformed switches remain disabled. Bash exhaustive projections are no longer re-spilled by the generic output wrapper, clear stale baseline artifact/elision metadata and suppress conflicting baseline notices on ACP complete projections, include truncation notices in async baseline accounting, preserve original display content and head-page truncation metadata in Search/AST results, prune orphaned nested headings to a fixpoint while keeping protected frame headings, protect real HTTP 4xx/5xx and multi-digit negative status lines, accept newline-terminated logs at the 10,000-line preview limit, and keep transient admission redaction failures classified as `redaction-failed`.

by [@snowykr](https://github.com/snowykr),
