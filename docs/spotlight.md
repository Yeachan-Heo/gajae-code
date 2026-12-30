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
| `spotlight.minBytes` | `4096` | Full captured results smaller than this are untouched. |

`spotlight.url` accepts `http://` and `https://`. A loopback endpoint such as
`http://127.0.0.1:PORT` is the normal local setup. Any non-loopback URL sends
tool output off this machine, so use only an endpoint you trust; the setting
description says this explicitly. No model, credential, or endpoint is bundled
or downloaded.

When `secrets.enabled` is on, outbound strings (context, source, and line items)
are passed through the repository's existing secret obfuscator before the POST.
If redaction cannot be prepared, no request is sent.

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
URL, transport/HTTP error, timeout, cancellation, malformed JSON, or
wrong-length/non-numeric reply resolves to `null`; `score` does not throw for
these failures.

## What gets shaped

- **Bash**: `executeBash()` captures the processed full stream only when
  Spotlight is enabled. After the normal `OutputSink` pass, the completed result
  is scored and the visible output is replaced only if the shaped text is
  strictly smaller than the baseline output and token estimation shows a
  measured saving. If the native shell minimizer already rewrote output, its one
  pass stands and Spotlight does not run again. The sink's persisted raw/full
  artifact is unchanged; when the baseline did not truncate and therefore saved
  no artifact, the exact full original is saved before any cut is accepted.
- **Search-type results**: the `output-meta` wrapper runs after the existing
  spill and inline backstop, then scores the original text. Only a result with a
  single text block is eligible, so images and multi-block or structured
  payloads are left alone. JSON object/array payloads are also left alone.
- **Excluded**: `read` (including explicit line ranges and raw reads), small
  results under `spotlight.minBytes`, images, structured/JSON protocol results,
  and every other tool.

## Kept lines, markers, and artifacts

The head three and tail three lines are always kept, together with any
error/failure/status lines (`error`, `failed`, `fatal`, `exception`, `denied`,
`not found`, `exit code`, `status: N`, and similar) regardless of score. For
search results, file/directory headings and limit summary lines are kept as
structure. Remaining lines are kept only when the scorer gives them a positive
score and they fit the existing output budget.

Each omitted contiguous range is replaced by a marker naming the range and the
artifact, for example:

```text
… [lines 4-39 omitted · full output: artifact://bash-art-1]
```

The full original is always readable through the existing `artifact://<id>`
mechanism. If the artifact cannot be saved completely (storage unavailable,
write failure, or an incomplete capped artifact), the result is not cut. A
shaped result records `details.meta.shaping` with the artifact ID, total/kept
line counts, omitted ranges, and `tokensBefore` / `tokensAfter` measured with
the repository's existing token-estimation heuristic. Shaping occurs once when
the result is created; earlier tool results and the prompt cache are never
rewritten. `details.meta.shaping` also makes the generic spill/backstop wrapper
skip a second cut.

## Fallback guarantees

When Spotlight is disabled, unconfigured, cancelled, timed out, returns no
usable scores, cannot save the artifact, or would not save tokens, the result
is exactly the existing output path. The disabled path performs no scorer call
and no output change.

## Attribution

Adapted from the Spotlight experiment at commit `0e29f2ba75` (MIT). Copyright (c) 2025 Mario Zechner, 2025–2026 Can Bölük, and
2026 Stencil Labs, Inc. See `NOTICE.md` and the headers in
`packages/coding-agent/src/spotlight/`.
