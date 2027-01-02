Read files, directories, archives, SQLite databases, images, audio, video, documents, internal resources, and web URLs through a single `path` string.

<instruction>
- One tool for filesystem, archives, SQLite, images, audio, video, documents (PDF/DOCX/PPTX/XLSX/RTF/EPUB/ipynb), internal URIs, and web URLs (reader-mode by default).
- You SHOULD parallelize independent reads when exploring related files.
- You SHOULD reach for `read` — not a browser/puppeteer tool — for fetching web content.
</instruction>

## Parameters

- `path` — required. Local path, internal URI (`agent://`, `artifact://`, `rule://`, `local://`), or URL. Append `:<sel>` for line ranges, raw mode, or special modes (e.g. `src/foo.ts:50-200`, `src/foo.ts:raw`, `db.sqlite:users:42`).
- `truncation` — optional `head` | `last` | `both`; selects which end of an over-budget result to retain. Configured default: {{TRUNCATION_DEFAULT}} (factory default: `last`); structural summaries and routes such as URLs, directories and converted documents default to `head`. A line-range selector still bounds the selection — this only picks which end of that selection survives the byte/line cap. SQLite row queries page via their own `limit`/`offset` and ignore it.
## Selectors
Append `:<sel>` to `path`. The bare path falls back to the default mode.

- _(none)_ — parseable code → structural summary (signatures kept, bodies elided); a plain text file → a bounded receipt of about {{RECEIPT_LINES}} lines or {{RECEIPT_KIB}} KiB, whichever is smaller; the configured truncation direction is {{TRUNCATION_DEFAULT}} (factory default: last). Line+hash anchors keep their real file line numbers and a footer names the omitted range. Archive members use the larger {{DEFAULT_MAX_LINES}}-line / 50 KiB budget. Converted documents, notebooks, URLs and directory listings still start from the beginning.
- `:50` / `:50-` — read from line 50 onward.
- `:50-200` — lines 50–200 inclusive.
- `:50+150` — 150 lines starting at line 50.
- `:20+1` — exactly one line.
- `:5-16,960-973` — multiple ranges in one call (sorted, overlaps merged).
- `:raw` — verbatim text; no anchors, no summary, no line prefixes.
- `:2-4:raw` or `:raw:2-4` — range AND verbatim; the two compose in either order.
- `:conflicts` — one-line-per-block index of every unresolved git merge conflict.

# Files

- Reading a directory path returns a depth-limited dirent listing.
{{#if IS_HL_MODE}}
- Reading a file with an explicit selector returns lines prefixed with `line+hash` anchors: `41th|def alpha():`. The 2-char hash is a content fingerprint that `edit` / `apply_patch` consume — copy it verbatim, NEVER fabricate. The pipe character after the hash is a separator, not part of the file content.
{{else}}
{{#if IS_LINE_NUMBER_MODE}}
- Reading a file with an explicit selector returns lines prefixed with line numbers: `41|def alpha():`.
{{/if}}
{{/if}}
- Parseable code without a selector returns a **structural summary**: declarations kept, large bodies collapsed to `..` (merged brace pair) or `…` (standalone). Summarized output ends with a footer of the form:

  `[NN lines across MM elided regions; read <path>:raw or a line range like <path>:1-9999 for verbatim content]`

  If the elided body is what you actually need, re-issue the **exact selector the footer names**. NEVER guess what's inside `..` / `…` — those markers carry no content.
- Structural summaries honor explicit `truncation`: `head` retains the beginning, `last` the end, and `both` both ends within the summary byte budget. Complete summary units and their original source anchors stay intact and in source order; budget omissions are marked where they occur. This does not switch to raw source. Summaries that fit are unchanged by direction.
- Directional windows identify the retained first/last lines and the omitted range; use the `re-read <path>:1-<total>` or `:raw` hint in the footer to recover the full content.

# Documents & Notebooks

Extracts text from PDF, Word, PowerPoint, Excel, RTF, and EPUB. Notebooks (`.ipynb`) are shown as editable `# %% [type] cell:N` text; edits round-trip back to the underlying JSON preserving notebook metadata. Add `:raw` to a notebook to bypass the converter and read the JSON directly.

# Images

Reading an image path returns the image itself for visual inspection by a vision-capable model.

# Audio

Reading an audio file attaches it to the conversation when the active model supports native audio input. Append `:<start>-<end>` to attach only a clip, using seconds or unit timestamps (e.g. `voice.mp3:0-10`, `call.mp3:1:30-2:15`, `clip.wav:90s-2m`). Audio-only `.webm` files use the same audio path. When native audio input is unavailable or media is blocked, the read returns a text summary without attaching audio.

# Video

With `video_read` enabled, models that accept images or declared video input and can call tools (except Kiro and Devin ACP) read an exact workspace video path for a preview or native reference; text-only models and excluded providers receive a text explanation instead of frames. Use `demo.mp4:0` for the first frame (zero-based), `demo.mp4:5s` or `demo.mp4:0:05` for a timestamp, or `demo.mp4:2-6` / `demo.mp4:1:30-2:30` for sampled frames from a time interval. Previews are silent. Eligible image-capable models receive timestamped sampled frames as ordinary images; verified Gemini routes on the official Google APIs send the verified video file inline while keeping sampled fallback; OpenAI native models such as Astra receive an opaque video reference. Use the returned `video_id` with `video_read` for more frames, or for sound only when the model supports audio input (otherwise the result states that sound was not included).

For speech as text, use `demo.mp4:transcript` or `demo.mp4:1:30-2:30:transcript`. This requires local Whisper (`gjc setup stt`) and both `ffmpeg` and `ffprobe` on PATH, not an audio-capable chat model. Only `head` truncation is supported. Only the resulting text is returned; it does not attach the video or audio. Recordings over 20 minutes require a shorter interval. For `:transcript`, set `transcriptLanguage` only for an explicitly requested **spoken source** language (`ko`, `ja`, `en`, etc.) or `auto` for requested detection. Otherwise omit it (configured language, then automatic detection). Never infer it from the user's writing or requested output language. Translate the returned transcript separately when asked.

# Archives

Supports `.tar`, `.tar.gz`, `.tgz`, `.zip`. Use `archive.ext:path/inside/archive` to read a member, and append a normal selector to the inner path: `archive.zip:dir/file.ts:50-60`.

# SQLite

For `.sqlite`, `.sqlite3`, `.db`, `.db3`:
- `file.db` — list tables with row counts
- `file.db:table` — schema + sample rows
- `file.db:table:key` — single row by primary key
- `file.db:table?limit=50&offset=100` — paginated rows
- `file.db:table?where=status='active'&order=created:desc` — filtered rows
- `file.db?q=SELECT …` — read-only SELECT query

# URLs

- Default reader-mode: HTML pages, GitHub issues/PRs, Stack Overflow, Wikipedia, Reddit, NPM, arXiv, RSS/Atom, JSON endpoints, PDFs → clean text/markdown.
- `:raw` returns untouched HTML; line selectors (`:50`, `:50-100`, `:50+150`) paginate the cached fetched output.
- A colon in the URL authority is the port, never a line selector: `www.example.com:8080` and `https://example.com:8080` fetch that host:port with no line offset. Add a trailing slash before a selector on a bare host URL: `https://example.com/:80` reads line 80 of `https://example.com/`.

# Internal URIs

`agent://<id>`, `artifact://<id>`, `rule://<name>`, and `local://<name>.md` resolve transparently and accept the same line selectors as filesystem paths. Use `artifact://<id>` to recover full output that a previous bash/eval/tool result spilled or truncated.

Bundled skills have no filesystem home, so the skill tool and skill discovery report them as `embedded:gjc/skills/<name>/SKILL.md`; read that identifier verbatim. Bundled skill fragments, when surfaced, likewise use `embedded:gjc/skill-fragments/…` identifiers.

<critical>
- Always include `path`; never call `read` with `{}`.
- For line ranges, append the selector to `path`.
- Re-issue the selector named by a summary footer before relying on elided content.
</critical>
