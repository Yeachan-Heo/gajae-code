# read

> Read files, directories, archives, SQLite databases, internal resources, images, documents, and URLs through one `path` string.

## Source
- Entry: `packages/coding-agent/src/tools/read.ts`
- Model-facing prompt: `packages/coding-agent/src/prompts/tools/read.md`
- Key collaborators:
  - `packages/coding-agent/src/tools/path-utils.ts` — split `path` from trailing selectors; normalize local paths.
  - `packages/coding-agent/src/tools/archive-reader.ts` — detect `archive.ext:inner/path`, index archives, list/read entries.
  - `packages/coding-agent/src/tools/sqlite-reader.ts` — detect SQLite targets, parse selectors, render tables.
  - `packages/coding-agent/src/tools/fetch.ts` — URL parsing, fetch/render pipeline, URL cache/artifacts.
  - `packages/coding-agent/src/internal-urls/router.ts` — resolve public internal URLs (`agent://`, `artifact://`, `local://`, `gjc://`, and `rule://`) plus legacy non-public compatibility handlers.
  - `packages/coding-agent/src/edit/notebook.ts` — convert `.ipynb` to editable `# %% [...] cell:N` text.
  - `packages/coding-agent/src/utils/file-display-mode.ts` — decide line-number vs raw display.
  - `packages/coding-agent/src/workspace-tree.ts` — render directory trees.
  - `packages/coding-agent/src/tools/descriptors.ts` — registers `read: s => new ReadTool(s)`.

## Inputs

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `path` | `string` | Yes | Filesystem path, internal URL, or web URL. May end with a trailing selector such as `:50-100` or `:raw`. |
| `truncation` | `head` \| `last` \| `both` | No | Which end of over-budget output to retain. Bare local text and archive members use `read.truncation` (factory default: `last`); structural summaries, URLs, converted documents, directories, ranges, internal URLs, and other non-bare routes default to `head`. Structural summaries honor explicit directions without switching to raw source. SQLite row/schema/query/raw reads ignore this parameter. |


### Selector grammar

For normal file-like reads, `splitPathAndSel()` in `packages/coding-agent/src/tools/path-utils.ts` recognizes the final suffix only when it matches one of these forms:

| Suffix | Meaning |
| --- | --- |
| `:raw` | Raw/verbatim mode. Disables structural summaries and line prefixes. |
| `:N` / `:LN` | Start at 1-indexed line `N`, open-ended. |
| `:A-B` / `:LA-LB` | Inclusive 1-indexed line range. |
| `:A+C` / `:LA+LC` | `C` lines starting at `A`; tool converts this to end line `A + C - 1`. |
| `:range:raw` or `:raw:range` | Same line selection, but raw output. Bounded ranges apply the explicit end exactly with no leading/trailing context; open-ended ranges keep existing behavior. |

Validation in `parseLineRangeChunk()`:
- line numbers are 1-indexed; `:0` throws.
- `+` counts must be `>= 1`.
- `-` end must be `>= start`.

Selector parsing intentionally falls through for unrecognized trailing `:...`; archive and SQLite paths consume their own colon syntax.

URL selectors are parsed separately in `packages/coding-agent/src/tools/fetch.ts` and support `:raw`, `:N`, `:A-B`, `:A+C`, comma-separated multi-range selectors, and compound `:range:raw` / `:raw:range` — no optional `L` prefix there. Trailing selector components win over literal colons in the URL path, query, or fragment; percent-encode a literal colon tail (for example `%3A1`) when it would otherwise parse as a selector. A trailing `:raw` may be peeled after a query or fragment, and range-shaped or compound selectors are peeled after query/fragment trailing components too. A path ending in `:<digits>` followed by `:raw` keeps the literal path colon; use `:raw:<digits>` for a raw numeric line selector in that case. Per #9161, a colon inside the URL authority is always a port or userinfo separator, never a line selector: `https://example.com:8080`, `https://[::1]:8080`, `https://user:pass@example.com:80`, and `www.example.com:8080` keep their authority with no line offset. Add a trailing slash before a selector on a bare host URL (`https://example.com/:80`); range-shaped and compound selectors work after paths, host:port authorities, queries, and fragments.

## Outputs
- Single-shot `AgentToolResult` built through `toolResult()` in `packages/coding-agent/src/tools/tool-result.ts`.
- `content` is usually one text block. Image reads may return `[text, image]`.
- `details` is path-dependent. `ReadToolDetails` may include:
  - `kind: "file" | "url"` (URL path uses `kind: "url"`; file reads usually omit `kind`)
  - `isDirectory`
  - `resolvedPath`
  - `suffixResolution`
  - URL fields: `url`, `finalUrl`, `contentType`, `method`, `notes`
  - `truncation`
  - `displayContent` (unprefixed text + starting line for TUI rendering)
  - `summary` (`lines`, `elidedSpans`, `elidedLines`) for structural summaries
  - `meta` from `packages/coding-agent/src/tools/output-meta.ts`
- `details.meta.source` is set to the backing path, URL, or internal URL.
- `details.meta.truncation` carries shown range, total lines/bytes, next offset, and optional `artifactId` for cached URL output.
- Directory/archive listings and SQLite table lists also set `details.meta.limits` when list limits trigger.

## Flow
1. `ReadTool.execute()` accepts `{ path, truncation? }`. `file://...` inputs are expanded first with `expandPath()`.
   - `gjc read <path> --truncation head|last|both` passes the explicit direction through to the same tool payload.
2. It tries URL handling first via `parseReadUrlTarget()` from `packages/coding-agent/src/tools/fetch.ts`.
   - Plain URL reads call `executeReadUrl()`.
   - URL reads with line selectors load or refresh the URL cache with `loadReadUrlCacheEntry()` and paginate the cached text locally with `#buildInMemoryTextResult()` for a single range or `#buildInMemoryMultiRangeResult()` for multi-range selectors.
3. If not a web URL, it checks `session.internalRouter.canHandle(...)`.
   - Internal URLs are resolved with `internalRouter.resolve()`.
   - `agent://` query extraction (`/path` or `?q=`) bypasses pagination and returns the extracted content directly.
   - Other internal resources are paginated in-memory by `#buildInMemoryTextResult()`.
4. It tries archive resolution next with `#resolveArchiveReadPath()`.
   - `parseArchivePathCandidates()` scans for `.tar`, `.tar.gz`, `.tgz`, or `.zip` anywhere before `:sub/path`.
   - On success, `#readArchive()` either lists a directory or decodes an entry as UTF-8 text.
5. It tries SQLite resolution with `#resolveSqliteReadPath()`.
   - `parseSqlitePathCandidates()` scans for `.sqlite`, `.sqlite3`, `.db`, `.db3` before any `:table`, `:key`, or `?query` suffix.
   - `#readSqlite()` dispatches on `parseSqliteSelector()`.
6. Otherwise it treats the input as a local filesystem path.
   - `resolveReadPath()` expands `~`, resolves relative to session cwd, treats bare `/` as session cwd, and retries macOS screenshot/NFD/curly-quote variants.
   - If the path does not exist on disk and an ACP `readTextFile` bridge is present, the editor buffer is tried before suffix lookup so a just-written client buffer is not reported as missing.
   - Bridge failures fail closed by default: only an explicit `transport_unavailable` or `bridge_unavailable` code authorizes falling back to the agent host's disk. Structured denials (`permission_denied`, `-32001`) and raw OS errno values (`EPERM`, `EACCES`, …) do **not** fall back, because an errno at this boundary is ambiguous and reading the path locally would bypass a remote client's access decision.
   - If the path still does not exist, `findUniqueSuffixMatch()` does a workspace glob-based unique suffix lookup (skipped for remote mounts).
7. Directories go through `#readDirectory()`.
8. Non-directories branch by content type:
   - image metadata / inline image
   - editable notebook text
   - markit-converted document
   - structural summary for parseable code/prose
   - streamed text/line-range read
9. Local text reads are streamed by `streamLinesFromFile()` rather than loading the whole file. Non-raw explicit ranges add 1 leading and 3 trailing context lines; bounded raw ranges add no context.
10. Non-empty contiguous local reads are recorded in the file-read cache for edit recovery.
11. If suffix resolution happened, the first text block is prefixed with `[Path '...' not found; resolved to '...' via suffix match]`.

## Modes / Variants

### Local videos

For models that [can use video](../models.md#local-video) (tool-calling models that accept images or declare video input, except Kiro and Devin ACP), with `read` and the built-in `video_read` enabled, use an exact local workspace path. A bare `demo.mp4` provides metadata and a video ID; on the verified Gemini Google API route the provider also receives the full video inline (with sampled fallback), other eligible image-capable models receive a silent preview, and OpenAI native models such as Astra receive an opaque video reference. `demo.mp4:0` selects the first decoded frame (zero-based), `demo.mp4:5s` or `demo.mp4:0:05` selects a timestamp, and `demo.mp4:2-6` or `demo.mp4:1:30-2:30` samples up to eight frames from the selected interval. Frame numbers select decoded frames; displayed times can be approximate. Use the ID, never the path, with `video_read` for further frames, or for sound only when the model supports audio input; otherwise the result states that sound was not included.

`read` does not attach videos by suffix match, across workspace boundaries, in confinement, or when images are blocked. It does not copy the original video. Moving, replacing or deleting it prevents further decoding from that ID. Previously saved samples can still replay within the active branch and transport.

For speech as text, use `demo.mp4:transcript` or `demo.mp4:1:30-2:30:transcript`. Set up local Whisper with `gjc setup stt` and install both `ffmpeg` and `ffprobe` on PATH. File transcription does not enable or access the microphone. Only `head` truncation is supported; select a shorter interval to read later speech. GJC decodes the first audio track with FFmpeg, locally transcribes at most 20 minutes per request, and returns only text. No audio or frames are attached. The video must be an exact workspace file; blocked-media and confined sessions cannot transcribe it.

Pass `{"path":"demo.mp4:1:30-2:30:transcript","transcriptLanguage":"ja"}` to specify the spoken language for one call (`ko` for Korean, `ja` for Japanese). This overrides an explicitly configured `stt.language`; otherwise Whisper detects the language. Use `auto` to request detection even when a language is configured. For detection or non-English speech, `stt.modelName` values ending in `.en` use their multilingual counterpart. The first read downloads uncached weights (about 142 MB for `base`). Settings and microphone defaults are unchanged. Translate separately after transcription.

### Local recordings

For supported [Astra audio inputs](../models.md#local-audio-with-gpt-63-astra), `voice.wav` attaches the recording and `voice.wav:0-15` attaches only the first 15 seconds. Time starts at zero. Decimal seconds, `:1:30-2:15` and `:90s-2m` are also valid. Each clip is limited to 20 minutes. The visible result contains a summary; the private audio is sent separately after the tool results. Unsupported models, blocked media and confined sessions receive text only.

### Local text files
- No selector: if summarization is enabled and the file is small enough, `#trySummarize()` calls `summarizeCode()`.
  - Guards: file size `<= 2 MiB` (`MAX_SUMMARY_BYTES`), line count `<= 20_000` (`MAX_SUMMARY_LINES`).
  - Summary output keeps selected declarations and replaces elided spans with `...`. When at least one span is elided, the text content ends with a footer like `[NN lines across MM elided regions; read <path>:raw or a line range like <path>:1-9999 for verbatim content]` so the agent has a concrete recovery selector instead of a bare marker.
  - When an elided block sits between matching brace lines, `#renderSummary()` may merge them into one anchored line rather than emitting separate opener/closer lines.
  - Structural summaries default to `head`, independently of `read.truncation`. Explicit `head`, `last`, and `both` select complete summary units from the beginning, end, or both ends under `read.summaryMaxBytes` (default 20 KiB). Units are never split or duplicated; retained units stay in source order with their original line/hash anchors. Summaries that fit remain identical for all directions.
  - The summary body budget counts UTF-8 bytes, separators, and budget-omission markers. Recovery footers are outside that body budget. Omitted source ranges are marked at their actual positions, and the cap footer identifies the requested direction and provides full-source recovery selectors. An oversized unit stops selection from that edge rather than splitting its anchors. If even the omission marker cannot fit, the body is empty and its source-range notice accompanies the recovery footers.
- Explicit selector or summarization miss: streamed text read.
  - Bare local text uses the receipt budgets (`read.receiptBudgetLines` / `read.receiptBudgetBytes`), whose factory defaults are 50 lines and 10 KiB, and keeps the tail by default (`read.truncation` controls the configured direction). `read.defaultLimit` defaults to 300, but it is a collection/selection limit, not the bare receipt window.
  - Bare archive members use the shared 3000-line / 50 KiB cap and keep the tail by default.
  - Converted documents, notebooks, URLs, and directory listings default to head; explicit `truncation` selects another end when that route supports it.
  - Explicit non-raw ranges expand by `RANGE_LEADING_CONTEXT_LINES = 1` / `RANGE_TRAILING_CONTEXT_LINES = 3` on the constrained sides only.
  - Non-raw output uses `resolveFileDisplayMode()`:
    - optional line numbers when `readLineNumbers === true`
    - raw mode suppresses both

### Directory listings
- `#readDirectory()` calls `buildDirectoryTree()` with:
  - `maxDepth = 2`
  - `perDirLimit = 12`
  - `rootLimit = null`
  - `lineCap = limit` when a line selector was present, else unlimited at this layer
- `buildDirectoryTree()` sorts siblings by recency, shows file sizes and relative ages, and may mark `limits.resultLimit` when the tree truncates.
- Empty directories render as `(empty directory)`.

### Archives
- Supported archive containers: `.tar`, `.tar.gz`, `.tgz`, `.zip`.
- Syntax: `archive.ext`, `archive.ext:path/inside`, `archive.ext:path/inside:50-60`.
- `openArchive()` reads the whole archive into memory, then:
  - tar/tgz uses `new Bun.Archive(bytes)`
  - zip uses `fflate.unzipSync()`
- Archive paths normalize `/`, drop `.` segments, and reject `..`.
- Directory reads list immediate children; files show `name` plus ` (size)` when size > 0.
- Directory listing default limit is `500` entries in `#readArchiveDirectory()`.
- File entries are UTF-8 decoded. Non-UTF-8 entries return `[Cannot read binary archive entry '...' (...)]` instead of bytes.
- Text archive entries reuse the normal in-memory pagination/anchoring path.

### SQLite databases
- Database detection requires both a matching extension and a valid SQLite file header (`isSqliteFile()`).
- Selector forms from `parseSqliteSelector()`:

#### `db.sqlite`
- `kind: "list"`
- Lists non-`sqlite_%` tables with row counts.
- `#readSqlite()` caps the rendered list to `500` tables via `applyListLimit()`.

#### `db.sqlite:table`
- `kind: "schema"`
- Returns `sqlite_master.sql` plus sample rows.
- Sample size is `DEFAULT_SCHEMA_SAMPLE_LIMIT = 5`.

#### `db.sqlite:table:key`
- `kind: "row"`
- Resolves by primary key when the table has exactly one PK column; otherwise falls back to `rowid` lookup.
- No query parameters allowed on row lookups.

#### `db.sqlite:table?limit=...&offset=...&order=...&where=...`
- `kind: "query"`
- Defaults: `limit = 20`, `offset = 0`.
- `limit` is capped at `500`.
- `order` accepts `column` or `column:asc|desc` and must name an existing column.
- `where` is accepted only after `validateWhereClause()` rejects comments, semicolons, and control keywords like `LIMIT`, `OFFSET`, `UNION`, `ATTACH`, `PRAGMA`.
- Unknown query parameters throw.

#### `db.sqlite?q=SELECT ...`
- `kind: "raw"`
- Cannot be combined with table selectors or any other query param.
- Accepts exactly one explicit top-level `SELECT`. Comments, NUL, non-`SELECT` forms, and statement tails are rejected; semicolons inside quoted values and one final terminator are allowed.
- `executeReadQuery()` revalidates the same contract, rejects bound parameters, and streams at most 1,000 rows.

- Rendering caps in `packages/coding-agent/src/tools/sqlite-reader.ts`:
  - ASCII table width `120` (`MAX_RENDER_WIDTH`)
  - per-column width `40` (`MAX_COLUMN_WIDTH`)
  - when a table cuts any cell, a hint line says how to see full values; a query/raw result of exactly one row whose cells do not fit is rendered as a record instead (one `column: value` line per column)
  - records (`db.sqlite:table:key` and the one-row case above) show full, untruncated values; the record payload is capped at `DEFAULT_MAX_BYTES` (50 KiB, `MAX_RECORD_BYTES`), and when it is cut a truncation notice pointing at `substr()` is appended after that payload (so the full output can be slightly over 50 KiB)
- `#readSqlite()` opens Bun SQLite in `{ readonly: true, strict: true }`, enables and verifies `PRAGMA query_only = ON`, then sets `PRAGMA busy_timeout = 3000`. Readonly and query-only modes are defense in depth behind query validation.

### Documents
- `CONVERTIBLE_EXTENSIONS` in `packages/coding-agent/src/tools/read.ts` covers `.pdf`, `.doc`, `.docx`, `.ppt`, `.pptx`, `.xls`, `.xlsx`, `.rtf`, `.epub`.
- `convertFileWithMarkit()` converts the file to text/markdown.
- Converted output uses the normal shared limits and route direction (head by default); there is no line selector support inside the source document before conversion.
- Conversion failures return a text block like `[Cannot read .pdf file: ...]`.

### Jupyter notebooks
- `.ipynb` goes through `readEditableNotebookText()` unless `:raw` was requested.
- Output is editable plain text with markers like:

```text
# %% [code] cell:0
...
```

- Raw mode bypasses that conversion and falls back to file-text reading.

### Images
- Image detection is metadata-based (`readImageMetadata()`).
- Max accepted image size is `20 MiB` (`MAX_IMAGE_INPUT_BYTES`, re-exported as `MAX_IMAGE_SIZE`). Larger files throw.
- For an image path, `read` calls `loadImageInput()` and returns:
  - a text note from the image loader
  - an inline image block (for direct visual inspection by a vision-capable model)
- Unsupported/undecodable image formats throw a `ToolError`.

### Internal URLs
- `read` does not resolve these itself; it delegates to `session.internalRouter.resolve()`.
- Registered public protocols include `agent://`, `artifact://`, `issue://`, `local://`, `gjc://`, `pr://`, and `rule://`. Non-public compatibility handlers may exist in the router for legacy persisted guidance, but they are not part of the public coding-harness URI contract and must not be documented as user/model-facing read targets.
- Managed `ArtifactManager` byte-range and stream reads bind data to one captured file identity and metadata generation. Symlink, inode, metadata, or root replacement is refused rather than followed. Native streams retain a read-only file capability; path-backed chunks use bounded no-follow descriptor checks. Streams close their read handles on completion, error, or cancellation. Existing tree discovery budgets still apply; text ranges preserve Blob UTF-8 decoding, including BOM handling. This does not certify broader local-URL, owner/GC, or admission authority.
- `#handleInternalUrl()` behavior:
  - parses the URL with `parseInternalUrl()` so colons inside the host segment are legal
  - for `agent://`, treats non-root path extraction or `?q=` extraction as a special no-pagination mode
  - otherwise paginates the resolved text in memory
  - passes `immutable` through to `resolveFileDisplayMode()` so anchors are suppressed for immutable resources such as artifacts and agent outputs
- `issue://<N>` / `pr://<N>` (and the long form `issue://<owner>/<repo>/<N>` / `pr://<owner>/<repo>/<N>`) route through the same SQLite cache the `github` tool writes to; `?comments=0` selects the no-comments rendering. Bare `issue://` / `pr://` (and `issue://<owner>/<repo>` / `pr://<owner>/<repo>`) issue a live `gh issue list` / `gh pr list` for browsing, accepting `?state=`, `?limit=`, `?author=`, `?label=`. PR diffs share the same cache through `pr://<N>/diff` (numbered file listing with per-file hints), `pr://<N>/diff/<i>` (single file slice; 1-indexed), and `pr://<N>/diff/all` (verbatim unified diff); the listing and per-file slices are reconstructed from the cached unified-diff payload, so all three variants share one `gh pr diff` invocation per PR. Diff content is served as `text/plain`. Soft TTL `github.cache.softTtlSec` (default 5 minutes), hard TTL `github.cache.hardTtlSec` (default 7 days). Stale-hit returns the cached row and schedules a background refresh.

### Web URLs
- `parseReadUrlTarget()` accepts `http://`, `https://`, or `www.` targets.
- Plain URL reads call `executeReadUrl()` in `packages/coding-agent/src/tools/fetch.ts`.
- `:raw` means raw HTML/body fallback path; plain URL reads prefer rendered/reader-friendly output.
- `:N`, `:A-B`, `:A+C` do not refetch. They page over cached output from the prior or current URL render.
- For URL parsing, a colon inside the URL authority is the port (or userinfo separator), never a selector: `https://example.com:8080`, `https://[::1]:8080`, `https://user:pass@example.com:80`, and `www.example.com:8080` all parse with their stated host:port and no line offset. Selector suffixes that cannot belong to a valid authority (such as `:raw`, a line range, or a selector following an existing port) are still extracted; for an ambiguous numeric selector on a bare host URL, add a trailing slash so `https://example.com/:80` reads line 80 of `https://example.com/`. Parsing does not bypass fetch eligibility: `validatePublicHttpUrl()` still rejects URL credentials and private, loopback, link-local, or reserved targets before any request, so the credentialed and IP-literal examples remain blocked even though their host:port is parsed faithfully.
- URL render pipeline in `renderUrl()`:
  1. normalize scheme (`https://` added for bare `www.`)
  2. try special handlers for known sites unless raw
  3. fetch with `loadPage()`
  4. if content is image/PDF/DOCX/etc., try binary fetch + markit/image handling
  5. handle JSON directly, feeds via feed parser, plain text directly
  6. for HTML and non-raw mode, try markdown alternates, `URL.md`, content negotiation, feed alternates, HTML-to-text renderers, extracted linked documents, then `llms.txt`
  7. fall back to raw body text/html
- URL output is wrapped with a small header:

```text
URL: ...
Content-Type: ...
Method: ...
Notes: ...

---
```
- URL truncation keeps the `URL:`/`Content-Type:`/`Method:` (and `Notes:`) preamble intact for plain URL reads and non-bounded single-range reads. `head` retains the historical whole-output byte accounting; explicit `last`/`both` apply the 300-line / 50 KiB cap to the body only and then reattach the preamble. Bounded raw single-range selectors return only their selected lines. URL multi-range selectors select line coordinates against the cached URL output (including its header preamble when present) and return only their selected blocks without automatically reattaching the preamble.
- For plain and non-raw single-range URL reads, URL truncation metadata (`totalLines` / `totalBytes` and shown counts) describes the body window, not the preamble. For URL multi-range reads, and for bounded raw single-range `head` caps, metadata describes cached-output line coordinates including the preamble so absolute shown ranges and continuation offsets remain consistent with URL selectors. The preamble offset is recorded when the output is built; artifact rehydration stores a separate wrapped-coordinate offset so delimiter text is never rediscovered from content.

- `method` records the winning path (`json`, `feed`, `text`, `alternate-markdown`, `md-suffix`, `content-negotiation`, `image`, `markit`, `llms.txt`, `raw`, `raw-html`, etc.).
- URL reads may return an inline image block when the fetched resource is a supported image and survives resizing.

### Insane Search fallback compatibility setting (disabled)

- `web.insaneFallback` is retained as a compatibility setting and defaults to **off**. The production `read` path does not invoke the guard, dependency probes, Python bridge, vendored engine, or browser phase even when the setting is enabled; it appends a disabled-security note and preserves the normal `read` result.
- The vendored [`fivetaku/insane-search`](https://github.com/fivetaku/insane-search) engine remains packaged but is not a current `read` winning path, so `Method: insane` is not emitted.
- The fallback was disabled because a subprocess or browser handoff cannot preserve GJC's validated per-hop network route. The vendored curl transport classifies each redirect target, but it does not bind the validated DNS address to the subsequent connection; the Playwright phase also cannot constrain redirects and subresources to that boundary.
- Any future reactivation must remain public-content-only, must never auto-install Python/browser dependencies, and must continue to reject authentication, login, paywall, and CAPTCHA bypasses. Raw mode must remain ineligible for escalation.

## Side Effects
- Filesystem
  - Opens and streams local files.
  - Reads entire archives into memory before indexing.
  - May read URL-cache artifact files from the session artifacts directory.
  - Writes URL output artifacts when URL output is truncated or when line-range pagination needs a persisted cache body.
- Network
  - URL mode performs HTTP fetches, binary refetches, and alternate-endpoint probes.
- Subprocesses / native bindings
  - Uses Bun SQLite for `.db`/`.sqlite*`.
  - Uses `Bun.Archive` for tar/tgz and `fflate` for zip.
  - URL HTML rendering can delegate into site handlers and HTML-to-text backends from `packages/coding-agent/src/tools/fetch.ts`.
- Session state
  - Uses `session.internalRouter` for internal URLs.
  - Uses `session.allocateOutputArtifact()` for cached/truncated URL output.
- Background work / cancellation
  - `read` receives the dispatch `AbortSignal`. Cancellation is cooperative: audio and video reads stop and reap the active `ffprobe` or `ffmpeg` process; synchronous operations may finish before observing the signal.

## Limits & Caps
- Shared text truncation defaults from `packages/coding-agent/src/session/streaming-output.ts`:
  - `DEFAULT_MAX_LINES = 3000`
  - `DEFAULT_MAX_BYTES = 50 * 1024`
- Local bare text uses `read.receiptBudgetLines` / `read.receiptBudgetBytes` (factory defaults: 50 lines / 10 KiB); `read.defaultLimit` defaults to 300 but is not the receipt window size.
- Bare archive members use `DEFAULT_MAX_LINES = 3000` and `DEFAULT_MAX_BYTES = 50 KiB`; converted documents, notebooks, URLs, and directories default to head.
- Non-raw explicit line ranges add `1` leading and `3` trailing context lines on the constrained sides (`RANGE_LEADING_CONTEXT_LINES` / `RANGE_TRAILING_CONTEXT_LINES`). Bounded raw ranges (`:A-B:raw`, `:raw:A-B`, `:A+C:raw`) add no context and honor the explicit end exactly; plain `:raw` and open-ended `:A-:raw` keep their existing behavior.
- File streaming chunk size: `8 * 1024` bytes (`READ_CHUNK_SIZE`).
- Local streamed byte budget for non-raw line reads: `max(DEFAULT_MAX_BYTES, maxLinesToCollect * 512)`. Local single-range raw reads (bounded, plain, or open-ended) use `max(2 MiB, tools.readArtifactSpillThreshold * 1024)` instead; local multi-range raw blocks use the per-block cap described under Notes (see Limits multi-range caps).
- Structural summaries only run when file size `<= 2 MiB` and line count `<= 20_000`.
- Image input max: `20 MiB`.
- Directory tree caps for local directories: depth `2`, per-directory children `12`.
- Archive directory default list cap: `500` entries.
- SQLite:
  - default row query limit `20`
  - schema sample limit `5`
  - max query limit `500`
  - table list cap `500`
  - render width `120`, column width `40`
  - single-row record payload `50 KiB` (the truncation notice is appended after it)
  - busy timeout `3000` ms
- URL plain output caps are 300 lines / 50 KiB. URL single-range selector output (including bounded raw) uses the default in-memory 3000-line / 50 KiB limit; URL multi-range selectors use per-block caps matching line-range multi reads: `max(50 KiB, min(requested lines, 3000) * 512)` bytes. For URL `last` / `both`, single-range caps describe body bytes/lines only; the preamble is reattached for non-bounded reads, while bounded raw ranges return only the selected lines. URL `head` keeps the historical whole-output accounting for byte-identical compatibility. SQLite row/schema/query/raw reads ignore `truncation` and use their own query/sample limits.
- Inline fetched URL images:
  - source bytes cap `20 MiB`
  - post-resize inline output cap `300 KiB`
- Unique suffix auto-resolution glob timeout: `5000` ms.
- File-read cache holds `30` paths per session.

## Errors
- Validation and operational failures surface as `ToolError`.
- Selector errors include:
  - `Line selector 0 is invalid; lines are 1-indexed. Use :1.`
  - invalid `A+B` / `A-B` shapes
  - `Cannot combine query extraction with offset/limit` for `agent://.../path:50`
- Missing local/archive/sqlite paths first attempt unique suffix resolution; if no unique match exists they error.
- Out-of-bounds line reads do not throw. They return explanatory text with a suggestion such as `Use :1 ...` or `Use :<last line> ...`.
- Binary archive entries do not throw; they return a text notice.
- Document conversion failure returns a text notice.
- Image oversize/unsupported/invalid cases throw.
- SQLite parser rejects unsupported parameter combinations early; DB/runtime errors are caught and rethrown as `ToolError(message)`.
- URL fetch failure does not throw when HTTP fetch succeeds but `response.ok === false`; it returns a failed URL read with `method: "failed"` and explanatory notes.

## Notes
- `readSchema` examples include `https://example.com:L1-L40`, but URL selector parsing in `packages/coding-agent/src/tools/fetch.ts` does not accept `L` prefixes.
- Raw reads omit line anchors to preserve verbatim content. Single-range bounded raw reads (`:A-B:raw`, `:raw:A-B`, `:A+C:raw`) use the explicit end exactly and add no leading/trailing context or continuation footer (genuine byte/line caps still produce truncation metadata and the output-meta cap notice when wrapped); this applies across local files, ACP buffers, archives, converted documents, notebooks, internal URLs, and web URLs. Multi-range raw selectors are exact on routes with multi-range selection (local files, ACP buffers, archives, converted documents, notebooks, internal URLs, and web URLs). Plain `:raw` and open-ended file-like/internal `:A-:raw` keep existing behavior; web URL selectors use `:raw`, `:raw:<digits>`, or bounded `:A-B:raw` / `:raw:A-B` selectors (a literal `:<digits>` path tail before `:raw` is preserved) and do not accept open-ended `A-` ranges.
- Lines are LF-delimited and preserve CR bytes verbatim from CRLF input; bounded raw ranges follow the same line splitting as other reads.
- Bounded raw single-range caps depend on the read route: local files and converted-document/notebook explicit selector reads use `max(2 MiB, tools.readArtifactSpillThreshold * 1024)`; ACP buffers, archive members, internal URLs (except `skill://` and `embedded://` reads, which intentionally bypass result limits), and URL selector reads use the default in-memory 3000-line / 50 KiB budget. Multi-range blocks use the per-block caps described under Limits.
- Multi-range block caps and disclosure notices are provided by the shared renderer introduced in #9157; this change routes converted-document and web-URL multi-range selectors (raw and non-raw) through that renderer so capped blocks receive the same disclosure and aggregate truncation metadata.
- When an oversized line cannot fit a byte budget, window selection keeps a UTF-8-safe partial line rather than returning an empty window: `last` keeps the byte-capped suffix, `head` keeps the byte-capped prefix, and `both` keeps the same half-budget tail preview as single-range `both`. This applies to shared in-memory selection (ACP, archives, converted documents, notebooks, internal and web URLs), local streaming multi-range head previews, and multi-range oversized single-line blocks in every direction. Truncation metadata carries `partialLine` with the retained byte count and source-line size, the body disclosure or wrapper notice names the retained side, and retained preview bytes never split a multibyte UTF-8 character.
- When `tools.outputMaxColumns` clips a non-raw multi-range partial-line preview, the column cap keeps the retained side: head partials keep the prefix and tail partials keep the suffix so the end of the line remains visible. `partialLine.bytes`, output byte metadata, and the block disclosure then report the actually displayed byte amount and side; a head preview's display ellipsis is not counted as selected content bytes. Single-range column-clipped partial previews retain merged-dev behavior pinned by `read-goldens` (`changed/giant-last-partial.json`).
- Multi-range block disclosures reuse #9157's `disclosurePath` form. Web URL raw multi-range disclosures include the `:raw` selector needed to replay the cached raw URL render; non-URL routes keep the displayed path plus numeric range suffix used by #9157's disclosure renderer, so following those notices performs a normal range read.
- `splitPathAndSel()` intentionally treats unknown trailing `:...` as part of the path so `archive.zip:inner/file` and `db.sqlite:table:key` still work.
- `resolveReadPath()` contains macOS-specific filename fallbacks for screenshot timestamps, NFD Unicode normalization, and curly apostrophes.
- A bare `/` resolves to the session cwd, not the filesystem root.
- URL cache keys are session-scoped and normalized by requested URL + raw/rendered mode; both requested URL and final redirected URL are cached.
- URL line-range reads request `ensureArtifact: true, preferCached: true` so a later paginated read can reopen the same rendered body from artifact storage.
- Raw SQLite `q=` uses the same single explicit `SELECT` validator at selector parsing and execution; readonly and verified query-only connection modes remain defense in depth.

