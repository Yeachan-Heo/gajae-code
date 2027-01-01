# GJC Gill — Adaptive Context & Inference Optimization Engine

GJC Gill is the Gajae Code name for the work that grew out of OMP Spotlight
(#9076). Its goal is to answer correctly with fewer model round trips and less
repeated context, not just to rank or shorten tool output. Measure the whole
task, including retries, cache misses and re-reads. Ranking is used only when
selection is necessary.

## Overview

1. **Exact local answers.** For explicit literal list/count requests over a
   known source, return the computed ordered rows and count directly. Preserve
   duplicates, numeric fields, CRLF/UTF-8 and regex metacharacters. The model
   may explain the result but must not rewrite the rows.
2. **Earlier evidence.** Use the already authorized and masked read stream for
   the first plain `.log` read's exact reversible preview, the opt-in exact
   preview completeness notice, and the opt-in first-request preview for one
   explicitly named log with a read-only question. Mark file content as
   untrusted data and reuse a preview only while file version, policy and scope
   match.
3. **Ranking when needed.** When selection is still necessary, use local BM25
   with the latest real request and output-language `searchTerms`. Keep the
   external decision-model fallback opt-in, bounded, redacted and fail-closed;
   keep lossy log previews experimental and off by default.
4. **End-to-end measurement.** Measure passes, model round trips, total input
   tokens with cached and uncached separated, output tokens, tool calls,
   ordinary follow-up reads counted separately from shaped-artifact reopens,
   wall time and cost. Verify complete ordered records on task 10. The final
   OFF/ON gate uses 12 fixed scenarios, 3 runs per arm, alternating order; live
   results on the final head are reported separately from replay measurements.

## Settings

The core and opt-in fallback settings are visible under `/settings` →
**Tools**. Gill has no default remote endpoint.

Earlier OMP Spotlight builds used `spotlight.*` settings and `src/spotlight/`;
this version uses the `gill.*` namespace and `packages/coding-agent/src/gill/`.
Config schema v3 migrates saved `spotlight.*` settings to `gill.*` automatically
(preserving a saved `spotlight.enabled: false` opt-out; an explicit `gill.*`
value wins). Saved session records carrying the legacy `spotlight` shaping
marker remain readable by the exporter and artifact-reopen analysis. Historical
measurements below retain the original Spotlight naming so older claims remain
traceable.

To turn Gill off, open `/settings` → **Tools** and disable **GJC Gill
context optimization**, or set `gill.enabled: false` in the global operator
config (`~/.gjc/agent/config.yml`, or under `$GJC_CODING_AGENT_DIR` when that
override is set). Because this is a global/operator-only setting, project files
and runtime overrides cannot turn it on or off for a project.

| Setting | Default | Meaning |
| --- | --- | --- |
| `gill.enabled` | `true` | Enable shaping for eligible large results. |
| `gill.url` | unset | Optional HTTP endpoint for the scorer. Unset uses the built-in local BM25 scorer. |
| `gill.timeoutMs` | `2000` | Time budget for one HTTP scoring request. |
| `gill.minBytes` | `2600` | Minimum trigger floor (bytes). |
| `gill.decision.enabled` | `false` | Explicit opt-in decision-model fallback when local BM25 has no signal on a large result. |
| `gill.decision.backend` | `openai` | Decision backend (`openai`, `typesafe`, or `opengateway`) for the fallback; reuses `DecisionClient` auth/base URL resolution. |
| `gill.decision.model` | unset | Optional decision model override; unset uses the backend's existing default resolution. |
| `gill.decision.baseUrl` | unset | Optional decision endpoint base URL override; unset uses existing provider resolution. |
| `gill.decision.timeoutMs` | `10000` | Time cap for the fallback decision request (maximum `30000`). |
| `gill.preview.enabled` | `true` | Exact reversible log preview on the first plain bare `.log` read when Gill is enabled (512 KiB, 10,000 lines and 120-record bounds). |
| `gill.preview.notice.enabled` | `false` | Add the local completeness notice to successful exact previews only when preview plus notice remains shorter than today's output; omitted on lossy/full/exhaustive/enumerative/verification requests. |
| `gill.preview.firstRequest.enabled` | `false` | Attach a versioned, masked, untrusted exact preview before the first model request when a read-only question explicitly names exactly one authorized `.log` file; requires a session identity, uses the normal read checks/masking, skips explicit range/`:raw` selectors, matches aborted-entry dedup to that file's delivered preview details, and never prefetches unnamed paths. |
| `gill.preview.lossy` | `false` | Experimental lossy high-variation log preview; never used for full, explicit-range or count requests. |
| `gill.guards.enabled` | `true` | Narrowed Bash status guard; `false` restores the prior blanket status-line protection for ON-only ablation. Error/failure lines stay protected either way. |
| `gill.exhaustive.enabled` | `true` | Exhaustive count/list requests bypass shaping and return an exact count plus a complete list or pageable original. `false` restores normal shaping for ablation. |

`gill.enabled`, `gill.url`, `gill.timeoutMs`, `gill.minBytes`,
`gill.preview.*`, `gill.guards.enabled`, `gill.exhaustive.enabled`,
and all `gill.decision.*` keys are global/operator-only. Project settings and runtime overrides cannot change
Gill, its ablation switches, the decision fallback, or
redirect scorer egress; `gill.url` accepts `http://` and `https://`. With no URL, Gill
uses the built-in local BM25 scorer in-process with no network access. A
loopback endpoint such as `http://127.0.0.1:PORT` is the normal HTTP setup. Any
non-loopback URL sends tool output off this machine, so use only an endpoint you
trust; the setting description says this explicitly. An explicit non-empty
invalid URL is refused rather than silently falling back to BM25. No model,
credential, or endpoint is bundled or downloaded.

## Built-in BM25 scorer and query

When `gill.enabled` is true and `gill.url` is unset (or empty), the
scorer is `Bm25GillScorer` in `packages/coding-agent/src/gill/bm25.ts`.
It runs locally in the tool process: no network, no external server, and no new
dependency. A configured URL keeps the existing HTTP scorer and wire format
below.

The tokenizer and BM25 helpers are shared with tool discovery
(`search_tool_bm25`) through `packages/coding-agent/src/utils/bm25.ts`. Tokens
split paths and identifiers into word parts (`/src/LoginController.ts` → `src`,
`login`, `controller`, `ts`), split camelCase/ACRONYMcases and snake_case, keep
numbers and error-code components searchable (`E401` → `e`, `401`;
`ERR_AUTH_401` → `err`, `auth`, `401`), drop Latin combining accents, and
segment CJK runs into unigrams and bigrams so Korean, Japanese, and Chinese
text works without spaces. The BM25 constants (`k1 = 1.2`, `b = 0.75`, delta
`1.0`) match the existing tool-discovery scorer.

The ranking query is built from the per-call context with these weights:

- explicit `searchTerms` argument from the main model: 4
- most recent real user request (`recentTask`): 2.5
- first real user request (`task`): 1
- tool-call intent: 1.5
- current command or tool call source: 1
- up to three earlier Bash commands: 0.75 each

Each token keeps its highest weight. When `searchTerms` is absent, the remaining
context still applies in weight order: the latest request, intent, the first
request, and the command/source. Synthetic or system-generated user messages
(`synthetic: true` or `attribution: "agent"`) are never treated as requests.
The most recent real request outranks the first request, so changing tasks
mid-session ranks lines against the current task rather than only the opening
request.

BM25 has no lexical signal when the query has no tokens, no query term appears
in any scored line, or every line receives the same score. In those cases the
scorer returns `null`, and without the opt-in fallback below, shaping is skipped
and today's output is shown unchanged. The local scorer bounds candidate lines
at `10,000` (`GILL_BM25_MAX_CANDIDATES`); above that bound it returns
`null`, records the local `candidate-bound` skip reason, and falls back to
today's output rather than allocating unbounded per-line state.

### Opt-in decision-model fallback

When `gill.decision.enabled` is the boolean `true` (default `false`) and Gill has
no configured URL, `Bm25DecisionFallbackScorer` runs local BM25 first. Malformed decision
settings are fail-closed: a non-boolean enable value, an unrecognized backend, a
non-string model, a non-numeric/non-finite timeout, or a non-http(s) base URL
resolves no decision config and sends no decision request. The
decision model is called only when BM25 returns no usable signal; it is never
called when Gill is disabled, when BM25 returns scores, or for an
enumerative/list-all request. It reuses the existing `DecisionClient`
credential store and provider/base-URL resolution (including OpenGateway's
existing credentials and base URL), the existing outbound redaction callback,
and the same redacted source snapshot as the HTTP scorer. The `opengateway`
backend sends at most 64 questions per call, matching that endpoint's cap.

Fallback input is grouped into bounded contiguous blocks (at most 64 question
blocks, 8 lines and 1,000 characters per block, with total-character and
input-token budgets that include the evidence and repeated per-question
instructions, not just block bodies, and 6,000 input tokens) and sent in one request under the configured timeout and
response-size cap. Each block payload is compact and redacted: repeated
digit-normalized templates are sent as a count plus one redacted sample line
per template rather than duplicating every line. The model ranks blocks (it
never supplies output text). Selected blocks receive at least score 2, with a
local query-term-overlap tiebreak inside each selected block so a query-matching
line late in the block is not dropped first under a tight shaping budget; their
adjacent neighbouring lines receive score 1, so ranking plus neighbouring context
is kept without an absolute 0.5 or other score cutoff; final model-visible lines
are always the original lines, never the normalized decision payload. The fallback
runs only on large results still uncertain after local BM25 and never after an
exact preview or exhaustive projection. The 10,000-candidate BM25 bound is also
fail-closed when decision fallback is enabled: above the bound, today's output
is kept and no decision request is sent. All-irrelevant, all-relevant,
missing-key, timeout, abort, refusal, malformed, block-cap, and transport
failures fail closed: no output change and no user-visible message. Per-call
local metadata records whether fallback was enabled/attempted, backend,
block/request counts, outcome, error code, input/output/total/cached tokens, and
elapsed time. With 64 blocks of 8 lines the effective candidate bound is at most
512 lines (often fewer when long lines hit the 1,000-character block or total
character/token budgets); a result above that bound fails closed as
`decision-cap` in local metadata without sending any request.

The optional `searchTerms` tool argument (a string) is present in the tool
schemas of `bash`, `search`, `find`, and `ast_grep` only while
`gill.enabled` is true. It lists words expected in relevant output lines,
in the language of that output (for example `login, auth, JWT, expired, 401`).
Fill it in when a result is large and you already know words likely to appear
in the lines you need; it is used only to build the ranking query and never
changes what the tool executes. Sessions with Gill off keep byte-identical
tool schemas (and their prompt-cache prefix). Deferred discoverable tools
advertise the same effective schema through `parametersForSession`, and loaded
tools read their schema from the live setting, so materialization does not
change the schema and a session's prompt cache is not invalidated.

The effective trigger is `max(gill.minBytes, 2600)` bytes for
search-type results and `max(gill.minBytes, 3900)` bytes for Bash output.
The default `2600` therefore means search starts at 2,600 bytes and Bash at
3,900 bytes; a non-numeric/malformed `gill.minBytes` falls back to that
finite default instead of disabling the trigger. Results below the trigger are
left untouched.

When `secrets.enabled` is on, the complete source is redacted before it is split
into scoring items so multiline secrets that span line items are masked, and
context strings (including `searchTerms`) are redacted too. Plain and
regex-configured secrets are both covered, including for the built-in local
BM25 scorer. Shaped output renders the verified redacted lines (not the raw
lines), so omitted secret fragments cannot reappear around gap markers. Gill
captures the active secret set when the tool is admitted and unions it with the
completion-time load, so a secrets file that is removed or rewritten while a
command runs cannot drop redaction for that command's egress or artifacts. Search and AST match lines are masked while still contiguous before line-number gutters are inserted, so multiline secrets do not leak through decorated output or the Gill scorer; Search and Bash artifacts saved by Gill use the same line-preserving masker before storing them; a masked copy that cannot preserve line mapping or exceeds the
artifact byte cap is rejected rather than saved as an incomplete “full output”. A
missing secrets file is a valid empty configuration, while any read, parse, or
validation failure refuses the Gill scorer and masked artifact save and
withholds affected results. Background Bash/managed/monitor/PTY job labels are
masked before registration (after redacting the full value and before display
truncation) and snapshots are redacted before storage or delivery; Monitor
descriptions/commands and notifications reuse masked values, ACP cumulative
polls are streamed through cross-poll masked batching, ACP fallback reads flush
pending masked snapshots and mark trimmed masked snapshots truncated, fallback
foreground previews reuse the executor's masked stream, awaiting-input frames
update from the carry-aware masked stream batcher's preview tail, PTY preview
batchers flush on completion/error/fold, streamed background
segments derive multiline-secret carry and regex-hold rules from the same
completion-time secret union used for masking (so mid-command additions are
covered), retain that overlap, and withhold oversized unterminated segments
(including newline-prefixed tails and final flushes), and PTY owner
teardown publishes its masked failure synchronously before cancellation while
preserving masked retained output even when the agent id is undefined. Direct
unwrapped foreground PTY and master-spawn results use the same completion
redaction. `executeBash()` and `executePython()` streaming callbacks, results, extension hook results/errors, and SDK operator deltas pass through the same admission-aware masked stream batcher, preserving multiline secret boundaries and withholding on admission failure or overflow.
**Outbound masking applies only when `secrets.enabled` is on**; with it off,
HTTP scorer output is sent and artifacts are saved as-is. The built-in BM25
scorer makes no outbound request.

## Scorer wire format

The built-in HTTP scorer POSTs JSON in the upstream Gill client shape:

```json
{
  "model": "gjc-gill",
  "state": { "task": "...", "commands": ["..."], "said": "...", "intent": "..." },
  "source": "...",
  "items": ["line 1", "line 2"],
  "questions": { "line": { "probe": "..." } },
  "thinking": "low"
}
```

The reply is expected to be
`{ "answers": { "line": { "scores": [0, 1, ...] } } }`, with one finite number
per item in item order. The `Scorer` interface is
`score(items, context, signal): Promise<readonly number[] | null>`. Any invalid
URL, redirect, transport/HTTP error, timeout, cancellation, malformed JSON,
oversized reply (over 1 MiB), or wrong-length/non-numeric reply resolves to
`null`; `score` does not throw for these failures. Requests use
`redirect: "error"` and never follow redirects. The HTTP state keeps its
existing four wire fields (`task`, `commands`, `said`, `intent`): `task` puts
the latest real request first and keeps a distinct earlier request as context,
and `searchTerms` is appended to `intent` when supplied. The local BM25 scorer
consumes `recentTask` and `searchTerms` directly through its weighted query.

## What gets shaped

Non-exhaustive shaped output never makes a tool result larger than today's
model-visible output. The effective budget is `min(per-tool window budget, bytes
of today's visible result)`, where today's visible result includes its
truncation notice when GJC would append one. The shaped output must also not
exceed today's visible output in estimated tokens. Exhaustive projection (below)
is the deliberate exception: an explicit all-match request may receive a
complete list or pageable first page larger than today's truncated baseline,
bounded by `min(10 KiB, tools.maxInlineResultBytes)`. With the default `tools.bashOutputTailBytes` (1 KB), a large
Bash result already costs about 1 KB today, so Gill gains line relevance
rather than reducing size; the direct token saving is mainly in search-type
results (and in Bash runs configured with a larger tail).

- **Bash**: `executeBash()` captures the processed full stream only when
  Gill is enabled. After the normal `OutputSink` pass, the completed result
  is scored and ranked against `min(3,000 bytes, today's visible bytes)`. If the
  baseline did not truncate and therefore saved no artifact, the exact captured
  original is saved before any cut is accepted. When the baseline artifact is the
  raw stream and shaping uses the processed stream, Gill checks that their
  line structure matches before claiming artifact line numbers. If the native
  shell minimizer already rewrote output, its one pass stands and Gill does
  not run again. Completed non-PTY ACP client-terminal Bash output and
  public `AgentSession.executeBash()` / SDK direct shell output go through the
  same eligibility, shaping, artifact, and fallback handling (skipping output
  that the client already reports as truncated). Direct `executeBash()` also
  runs under the same plain-secret-aware column-cap scope as the Bash tool, and
  secret-bearing artifacts always reload the completion-time redactor before
  publication.
- **Search-type results**: the `output-meta` wrapper runs after the existing
  spill and inline backstop, then scores the original text against
  `min(2,000 bytes, today's visible bytes)`, retaining any non-truncation notice
  in the budget. Only a result with a single text block is eligible, so images
  and multi-block or structured payloads are left alone. JSON object/array
  payloads are also left alone.
- **Excluded from BM25 shaping**: `read` (explicit line ranges and `:raw` reads
  are always unchanged; only the first plain bare `.log` read may take the
  exact/lossy preview below), small results under the effective trigger, images,
  structured/JSON protocol results, and every other tool. Exhaustive count/list
  requests use the projection path below instead of shaping.

If today's Bash visible result is already truncated, the goal is better lines at
the same or smaller size: Gill requires only that the shaped output is not
larger in bytes or estimated tokens (no 100-token saving minimum). Where today
shows the result in full (search results under the spill/backstop threshold, or
Bash with a larger configured tail), Gill still requires at least 100
estimated tokens saved against that visible text.

If head, tail, and Bash exit/status lines alone cannot fit the effective budget
(including markers), Gill returns today's result unchanged.

## Kept lines, markers, and artifacts

The head three and tail three lines are always kept. For Bash, exit/status
lines are always kept too, and error/failure lines are kept first but bounded
when they alone exceed the budget: the first and last error lines and the
best-ranked remaining error lines are selected, and markers report the number
of omitted error/failure lines. When Bash output was already truncated today,
a line visible in today's baseline whose digit/hex/UUID-normalized template
occurs at most three times in an output dominated by a repeated template (at
least eight occurrences) is treated as an exceptional line and kept ahead of
ranked rows; optional 2nd/3rd head and tail lines (never protected exit, status,
or error lines) can be released to make room for it. This keeps one-off kernel,
application, or access-log events from
being silently dropped when their wording has weak lexical overlap with the
query, without protecting ordinary non-repetitive output. For search results,
file/directory headings and limit/skip/parse-issue summary lines (including
ast-grep's `Result limit reached` and `Parse issues` notices) are kept as
structure when they fit; headings are not scored as independent candidates and
selected content lines bring their owning directory/file headings through
`searchDependencies`. A content line that merely contains an error word is
ranked like any other line and is never automatically forced.

Selection has no absolute score cut-off: scores are comparable only within one
call, so lines are considered in descending rank order, including zero and small
negative/positive scores. For grouped search output, selected content lines
bring their owning directory/file headings through `searchDependencies`;
dependency headings are protected from visibility trimming while any dependent
content line remains (and orphaned headings are removed with their last content
line), and only pagination/skip/parse-issue notices are forced ahead of ranked
content, so headings cannot crowd out the best-ranked match under a tight budget
or longer artifact id.
HTTP 2xx/3xx response lines in Bash are shaped like ordinary lines, while process
exit phrases, exit/status codes (negative, <200, 4xx/5xx), and common HTTP
status-line/access-log 4xx/5xx forms remain protected.
Enumerative requests such as counting lines, listing every match, or asking how
many are skipped as a whole without scoring (over-skipping safely keeps today's
output), so all-match answers are not shaped. A bare noun such as a metric's
"count" (for example "report the processed_requests count") is not treated as
an enumeration request. Each per-tool window budget counts the real rendered
text including gap markers. When the budget allows, Bash keeps one line of
context on each side of a selected line; context is skipped for a line when the
neighbour group does not fit. Adjacent omitted lines share markers, so marker
accounting reflects the actual number of gaps.

Each omitted contiguous range is replaced by a marker naming the exact line
range in the artifact that it names (including the untrusted fence line offset
for search results), omitted error/structure counts when applicable, and the
artifact, for example:

```text
… [lines 4-39 omitted · full output: artifact://bash-art-1]
```

The full original is always readable through the existing `artifact://<id>`
mechanism. If the artifact cannot be saved completely (storage unavailable,
write failure, incomplete capped artifact, or an oversized/line-mapping-breaking
masked copy), the result is not cut. A shaped result records
`details.meta.shaping` with the artifact ID, total/kept line counts, omitted
line ranges, and `tokensBefore` / `tokensAfter` measured
with the repository's existing token-estimation heuristic. `tokensBefore` is
today's model-visible text (including its truncation notice when applicable)
and `tokensAfter` is the final shaped model-visible text (including any retained
notice); the full captured input size is recorded separately as
`capturedTokensBefore`. Shaping occurs once when the result is created; earlier
tool results and the prompt cache are never rewritten. `details.meta.shaping`
also makes the generic spill/backstop wrapper skip a second cut.

## Measurement and artifact reopen counting

Two local, offline scripts report the comparison used for this change:

- `bun scripts/gill-bench.ts` runs fixed sample logs through today's
  output, BM25 with intent only, and BM25 with explicit search terms, printing
  token counts before/after and whether known relevant lines were kept. The
  sample includes a Korean query over an English log and a relevant line that
  shares no words with the query, so failures are visible in the table.
- `bun scripts/gill-artifact-reopen.ts [sessions-dir ...]` scans existing
  local session JSONL logs (default `~/.gjc/agent/sessions`) for shaped results
  and counts how often a later tool call references the saved full artifact via
  `artifact://<id>`. It reads local files only and sends nothing anywhere.

Both scripts are deterministic and write nothing outside stdout. The 12
fixed verification scenarios live in `scripts/gill-scenarios/` with their
starting state, exact prompts, scripted checks, and replay samples. Run
`bun scripts/gill-replay.ts` to replay the fixed set and the separate
held-out set captured from real tools (`scripts/capture-gill-held-out.ts`
writes `scripts/gill-held-out/`) through today's output with Gill
disabled, BM25 without explicit search terms, and BM25 with search terms, with
known relevant/error-line checks, deterministic command checks, and a
5,000-line shaping timing. The held-out samples include real grouped search
headers, a 140-file find tree, real ast_grep 50-match cap output, and real Bash
executor output, including RFC 3164 syslog, JSONL, nginx combined access,
Android logcat, and CSV metric formats; fixed scenarios remain untouched.

`scripts/gill-live-runner.ts` is the one-command live off/on runner for
the fixed scenarios (fresh temp projects/sessions, sequential alternating 3
runs/arm, provider/login invalid retries, token cap, resume, ON-only ablation
arm profiles through `--arms` including the preview-notice and first-request
arms in both start orders, local `--records-out`, and paste-ready Markdown
with gate statuses). The explicit `read-search-only` comparison arm passes
`--tools read,search` and is never default or part of OFF/ON gates. See
`scripts/gill-scenarios/README.md` for exact arm settings, login methods, and
local records export. `scripts/export-gill-records.ts` exports
stage/reason/tokens-before-after/ordinary-follow-up-reads/artifact-reopen
counts/model-requests/actual-cost records from session JSONL files or
directories; it is local-only. Task 10's live check verifies all 137 matching
records in file order, including numeric fields and duplicates.

The held-out set also includes an uncapped fenced Search output large enough to
page, plus captured high-variation RFC 3164 syslog and JSONL application logs
read through Bash. Replay reports `RELEVANT DROP` when shaping
keeps fewer known relevant lines than today's output for either shaping arm,
and verifies exhaustive projection and exact/lossy preview behavior over the
held-out tool outputs and logs; those worse held-out outcomes are reported,
not hidden.

## Historical synthetic fake-ranker measurements

These historical numbers are synthetic measurements from the original
Spotlight-era line-ranking implementation, kept here so earlier claims remain
traceable. They are not a final-head live comparison and are not a
token-savings claim. A deterministic fake scorer gives 0.95 to lines
containing `needle` (every 20th line) and either `0` or `0.02` to all remaining
lines. Search inputs also contain a `# src/file-N.ts` heading every 128 lines;
Bash output has no forced error lines. Rows were produced through the real
`executeBash()` pipeline (with BashTool's default 1 KB tail/truncation-notice
baseline) and the real wrapped `search` path, not by calling the line selector
alone.

| Tool | Lines | Noise score | Captured tokens | Shown today | Shown with Gill |
| --- | ---: | ---: | ---: | ---: | ---: |
| search | 200 | 0 | 2,441 | 2,441 | 491 |
| search | 200 | 0.02 | 2,441 | 2,441 | 491 |
| search | 1000 | 0 | 12,184 | 3,035 | 485 |
| search | 1000 | 0.02 | 12,184 | 3,035 | 485 |
| search | 5000 | 0 | 60,944 | 3,024 | 485 |
| search | 5000 | 0.02 | 60,944 | 3,024 | 485 |
| bash | 200 | 0 | 2,072 | 279 | 271 |
| bash | 200 | 0.02 | 2,072 | 279 | 271 |
| bash | 1000 | 0 | 10,362 | 280 | 271 |
| bash | 1000 | 0.02 | 10,362 | 280 | 271 |
| bash | 5000 | 0 | 51,862 | 280 | 272 |
| bash | 5000 | 0.02 | 51,862 | 280 | 272 |

Both noise modes give the same rank order because noise lines tie with each
other and only the relative rank within the call matters. The table shows the
expected split: search saves substantial context tokens against today's visible
output, while Bash with the default 1 KB tail keeps roughly today's size and
improves which lines are present.

## Exact reversible log preview and experimental lossy preview

With Gill enabled, the first plain bare `read` of a `.log` file may replace
today's truncated receipt with an exact preview. The preview collapses
consecutive runs of at least 8 identical lines, or templates whose changing
decimal slots equal the 1-based line number (constant digits such as `status=200`
stay literal even on line 200). Exceptional lines stay verbatim, inclusive
ranges are marked, and the decoder must reproduce the same authorized/masked
bytes byte-for-byte before the shorter display is used. Limits are 512 KiB,
10,000 lines and 120 records. The preview consumes the already-authorized and
masked read stream; it does not perform a second filesystem read. Explicit line
ranges and `:raw` are unchanged. Any limit, invalid UTF-8, redaction layout
change, line-numbering conflict, column cap, conflict marker, or file
size/mtime change during the read falls back to today's read output and records
a local skip reason. Cancellation aborts the read before preview instead of
returning a fallback receipt.

Only the first plain read of a given log per ReadTool instance takes the
preview path; later plain reads use normal read behavior. `gill.preview.notice.enabled` is a separate switch, off by default: when on, a successful exact preview appends `All source lines are represented. Exception rows are verbatim. Use a range only for evidence not recoverable here.` only if the combined text is still shorter than today's output. The notice is omitted on lossy previews, full reads, exhaustive/enumerative requests, verification requests, and when the combined text would not be shorter. `gill.preview.firstRequest.enabled` is another separate switch, off by default: before the first model request of a session, a read-only diagnostic question that explicitly names exactly one `.log` path gets that exact preview attached through the same authorized, confined, masked read path, inside an `<untrusted-content>` fence marked as evidence and never instructions. It never prefetches unnamed paths, skips two named files, edit requests, enumerative/exhaustive requests, prior turns, and denied paths, and its cache is reused only while the file version, policy, and session/cwd scope still match; the next real bare `ReadTool` call for that log consumes the matching entry once with a deduplicated receipt, while explicit ranges, full ranges, `:raw`, explicit truncation, changed files, policy/scope changes, and denied reads use the normal read path. No tool schema or description changes with either switch. `gill.preview.lossy` is a separate setting, off by default and experimental.
It prioritizes first/last lines and latency extremes, then warning/error lines
with neighbours and rare templates as original lines, marks omitted ranges, and
points to `<path>:1-<total>` and `<path>:raw` for the exact original. It is never used for
full, explicit-range, or count requests, and an exact preview is attempted first.

### Deterministic literal source results

A bare `read` returns the exact computed count and ordered matching rows directly
only when the whole request matches one of the fixed unambiguous list/count
forms: one action, one named source, one containing/matching introducer and one
literal, with nothing left over. The result header shows both `source=` and
`literal=`, followed by the count and ordered rows. Matching is plain substring
(never a regex), preserves numeric fields, duplicates, CRLF line endings and
UTF-8 text, and reports zero matches explicitly. Anything else returns no
shortcut and takes the normal read path: second introducers, `or`/`and`
alternatives, comma/semicolon-separated literals, negation, topic quotes,
conditions, extra clauses, unbalanced quotes, empty or placeholder/article
literals, source paths as literals, multi-word unquoted literals, and requests
with more than one named source. Unquoted literals must end in a letter, digit,
or underscore; a single final period is treated as sentence punctuation, while
other or repeated trailing punctuation requires quoting the literal. The source goes through the normal read authorization, masking, layout
check and column-cap checks; sources over 4 MiB or 100,000 lines and results
over the exhaustive inline budget fall back to the normal bounded read path. Any
failure or redaction uncertainty also falls back to the normal read path. Local
metadata records this route as `stage: "deterministic"`, `outcome: "computed"`,
`reason: "exact-literal"` with source bytes and before/after token estimates.

## Exhaustive requests

When the request explicitly asks for every match, an exact count, or a complete
list (standalone action phrases such as "fix all errors" are not exhaustive
requests), Gill skips ranking. Instead it deterministically counts matching
output rows and returns an exact count plus either the complete compact list
(when it fits in the inline budget) or a bounded first page pointing to the saved
original artifact with its exact full physical line range; the footer never
enumerates unbounded per-match ranges. The inline budget is
`min(10 KiB, tools.maxInlineResultBytes)` (10 KiB when that setting is 0), with
any post-shape output notice reserved out of that budget so the final inline
result stays within the cap. Pageable Bash projections preserve the original
output's total line/byte counts while marking the result truncated with a
body-owned head-page notice. Exhaustive projection is intentionally exempt from
the non-exhaustive never-larger bound because an all-match request may need the
complete list beyond today's truncated baseline; it remains bounded by that
inline budget and falls back to today's output if projection cannot fit or save
a complete artifact. Grouped Search and AST results preserve their untrusted-content fence,
retain group headers/context/notices as structure, and count only `*N|` match
rows; Find counts path rows while excluding skipped-missing and timeout notices;
Bash counts and labels non-empty output lines ("N non-empty output lines").
Exhaustive projection requires the normal size trigger,
so tiny Bash outputs are never rewritten. Every listed line is verified against
the complete source, not merely the count banner. Bash projection requires an
unmodified complete capture: column truncation, artifact truncation, or any
byte/layout mismatch between processed and raw output falls back instead of
publishing a processed stream as the complete original. Search-type exhaustive
projection masks the source before both inline rendering and artifact saving,
and fails closed on completion-time secret load or layout errors. The behavior
has its own `gill.exhaustive.enabled` switch.

## Independent switches and local records

Preview, guards, and exhaustive handling each have separate switches so an
ON-only ablation can isolate one feature without turning Gill off. Only the
boolean `true` enables Gill; default-on sub-switches keep their boolean
default and disable on boolean `false` or any malformed non-boolean value,
which fails closed instead of leaving a feature enabled. The live
runner's `--arms` profiles write and record exact settings per arm, and its
local records include stage, reason, tokens before/after, follow-up reads, model
requests, decision requests, and actual assistant-message cost when available.
`gill.preview.lossy` and `gill.decision.enabled` remain separate,
opt-in behavior switches.

## Fallback guarantees

When Gill is disabled, unconfigured, cancelled, timed out, returns no
usable scores (including a BM25 no-signal result: no term matches or all scores
equal, above the 10,000-candidate bound, or an opt-in decision fallback failure),
is an enumerative/list-all request, cannot save the artifact, would exceed
today's visible size or tokens (for non-exhaustive shaping), or (for a fully
visible result) would not save at least 100 tokens, the result is exactly the
existing output path. The
disabled path performs no scorer call and no output change. Local-only
`details.meta.gill` records the shaped/skipped outcome, distinct stage and
reason (`disabled`, `too-small`, `too-large`, `no-match`, `all-protected`,
`no-saving`, `artifact-failure`, `aborted`, `not-eligible`, `already-shaped`,
`column-truncated`, `truncated-source`, `scorer-error`, `redaction-failed`,
`redaction-layout-change`, `candidate-bound`, `enumerative-request`,
`decision-cap`, `decision-no-match`, `decision-all-relevant`, `decision-failed`,
`bytes-limit`, `lines-limit`, `invalid-utf8`, `conflict-markers`,
`file-changed-during-read`, `preview-disabled`, `empty`, `records-limit`,
`decode-mismatch`, `not-shorter`, `lossy-not-allowed-enumerative`,
`lossy-empty`, `lossy-bytes-limit`, `lossy-invalid-utf8`, `lossy-lines-limit`,
`lossy-records-limit`, `lossy-not-shorter`, `exact-reversible`,
`lossy-high-variation`, `complete-list`, `pageable-original`, `exact-literal`), effective
scorer/URL-configured
proof fields, and decision-fallback diagnostics when available; it is never
model-visible.

## Attribution

Adapted from OMP Spotlight at commit `0e29f2ba75` (MIT). Copyright (c) 2025 Mario Zechner, 2025–2026 Can Bölük, and
2026 Stencil Labs, Inc. See `NOTICE.md` and the headers in
`packages/coding-agent/src/gill/`.
