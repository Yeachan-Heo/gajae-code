# Spotlight tool-output shaping

Spotlight is an opt-in, user-configured line ranker for large tool results. It
is the first slice of the upstream Spotlight experiment adapted for GJC: it shapes
large Bash output and search-type results (the built-in `search`, `find`, and
`ast_grep` tools). Compaction ranking is not part of this version.

## Settings

All four settings are visible under `/settings` → **Tools**. Spotlight is off by
default and has no default remote endpoint.

| Setting | Default | Meaning |
| --- | --- | --- |
| `spotlight.enabled` | `false` | Enable shaping for eligible large results. |
| `spotlight.url` | unset | HTTP endpoint for the scorer. Required when enabled. |
| `spotlight.timeoutMs` | `2000` | Time budget for one scoring request. |
| `spotlight.minBytes` | `2600` | Minimum trigger floor (bytes). |

`spotlight.url` accepts `http://` and `https://`. A loopback endpoint such as
`http://127.0.0.1:PORT` is the normal local setup. Any non-loopback URL sends
tool output off this machine, so use only an endpoint you trust; the setting
description says this explicitly. No model, credential, or endpoint is bundled
or downloaded.

The effective trigger is `max(spotlight.minBytes, 2600)` bytes for
search-type results and `max(spotlight.minBytes, 3900)` bytes for Bash output.
The default `2600` therefore means search starts at 2,600 bytes and Bash at
3,900 bytes. Results below the trigger are left untouched.

When `secrets.enabled` is on, outbound strings (context, source, and line items)
are passed through the repository's existing secret obfuscator before the POST,
and a search artifact saved by Spotlight masks those secrets before storing it.
If redaction cannot be prepared, no request is sent. **Outbound masking applies
only when `secrets.enabled` is on**; with it off, tool output is sent and saved
as-is.

## Scorer wire format

The built-in HTTP scorer POSTs JSON in the upstream Spotlight client shape:

```json
{
  "model": "gjc-spotlight",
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
`redirect: "error"` and never follow redirects.

## What gets shaped

- **Bash**: `executeBash()` captures the processed full stream only when
  Spotlight is enabled. After the normal `OutputSink` pass, the completed result
  is scored and ranked against an explicit 3,000-byte window budget that does
  not depend on the baseline size. The visible output is replaced only if the
  shaped text is smaller and token estimation shows at least 100 tokens saved
  against the captured input. If the native shell minimizer already rewrote
  output, its one pass stands and Spotlight does not run again. The sink's
  persisted full artifact is unchanged; when the baseline did not truncate and
  therefore saved no artifact, the exact captured original is saved before any
  cut is accepted. When the baseline artifact is the raw stream and shaping uses
  the processed stream, Spotlight checks that their line structure matches
  before claiming artifact line numbers.
- **Search-type results**: the `output-meta` wrapper runs after the existing
  spill and inline backstop, then scores the original text against an explicit
  2,000-byte window budget. Only a result with a single text block is eligible,
  so images and multi-block or structured payloads are left alone. JSON
  object/array payloads are also left alone.
- **Excluded**: `read` (including explicit line ranges and raw reads), small
  results under the effective trigger, images, structured/JSON protocol results,
  and every other tool.

## Kept lines, markers, and artifacts

The head three and tail three lines are always kept. For Bash, exit/status
lines are always kept too, and error/failure lines are kept first but bounded
when they alone exceed the budget: the first and last error lines and the
best-ranked remaining error lines are selected, and markers report the number
of omitted error/failure lines. For search results, file/directory headings and
limit/skip summary lines are kept as structure when they fit; a content line
that merely contains an error word is ranked like any other line and is never
automatically forced.

Selection has no absolute score cut-off: scores are comparable only within one
call, so lines are considered in descending rank order, including zero and small
negative/positive scores. Each per-tool window budget counts the real rendered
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
write failure, or an incomplete capped artifact), the result is not cut. A
shaped result records `details.meta.shaping` with the artifact ID, total/kept
line counts, omitted line ranges, and `tokensBefore` / `tokensAfter` measured
with the repository's existing token-estimation heuristic; `tokensBefore` is
the unshaped captured input and `tokensAfter` is the shaped text. Shaping occurs
once when the result is created; earlier tool results and the prompt cache are
never rewritten. `details.meta.shaping` also makes the generic spill/backstop
wrapper skip a second cut.

## Synthetic fake-ranker measurements

These numbers are synthetic: a deterministic fake scorer gives 0.95 to lines
containing `needle` (every 20th line) and either `0` or `0.02` to all remaining
lines. Search inputs also contain a `# src/file-N.ts` heading every 128 lines;
Bash output has no forced error lines. Each row uses a fixed per-tool window
budget of 2,000 bytes for search or 3,000 bytes for Bash and fixed context/
head/tail rules.

| Tool | Lines | Noise score | Tokens before | Tokens after | Lines kept |
| --- | ---: | ---: | ---: | ---: | ---: |
| search | 200 | 0 | 2,441 | 484 | 26 |
| search | 200 | 0.02 | 2,441 | 484 | 26 |
| search | 1000 | 0 | 12,184 | 477 | 22 |
| search | 1000 | 0.02 | 12,184 | 477 | 22 |
| search | 5000 | 0 | 60,944 | 477 | 23 |
| search | 5000 | 0.02 | 60,944 | 477 | 23 |
| bash | 200 | 0 | 2,071 | 740 | 53 |
| bash | 200 | 0.02 | 2,071 | 740 | 53 |
| bash | 1000 | 0 | 10,361 | 735 | 45 |
| bash | 1000 | 0.02 | 10,361 | 735 | 45 |
| bash | 5000 | 0 | 51,861 | 735 | 45 |
| bash | 5000 | 0.02 | 51,861 | 735 | 45 |

Both noise modes give the same rank order because noise lines tie with each
other and only the relative rank within the call matters; small positive noise
therefore no longer defeats the fixed window.

## Fallback guarantees

When Spotlight is disabled, unconfigured, cancelled, timed out, returns no
usable scores, cannot save the artifact, or would not save at least 100 tokens,
the result is exactly the existing output path. The disabled path performs no
scorer call and no output change.

## Attribution

Adapted from the Spotlight experiment at commit `0e29f2ba75` (MIT). Copyright (c) 2025 Mario Zechner, 2025–2026 Can Bölük, and
2026 Stencil Labs, Inc. See `NOTICE.md` and the headers in
`packages/coding-agent/src/spotlight/`.
