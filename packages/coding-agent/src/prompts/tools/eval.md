Run code in a persistent kernel using a list of cells.

<instruction>
Each call submits one or more cells. Cells run in array order. State persists within each language across cells **and across tool calls**.

Cell fields:

- `language` — {{#if py}}`"py"` for the IPython kernel{{/if}}{{#ifAll py js}}, {{/ifAll}}{{#if js}}`"js"` for the persistent JavaScript (QuickJS) sandbox{{/if}}.
- `code` — cell body, verbatim. Newlines, quotes, and indentation are JSON-encoded; no fences, no headers.
- `title` (optional) — short label shown in the transcript (e.g. `"imports"`, `"load config"`).
- `timeout` (optional) — per-cell timeout in seconds (1-600). Default 30.
- `reset` (optional) — wipe this cell's language kernel before running.{{#ifAll py js}} Reset is per-language: a `py` cell's reset does not touch the JavaScript sandbox and vice versa.{{/ifAll}}

**Work incrementally:**

- One logical step per cell (imports, define, test, use).
- Pass multiple small cells in one call.
- Define small reusable functions for individual debugging.
- Put workflow explanations in the assistant message or `title` — never inside cell code.
{{#if py}}- Python cells run inside an IPython kernel with a live event loop. Use top-level `await` directly (e.g. `await main()`); `asyncio.run(…)` raises "cannot be called from a running event loop".{{/if}}
**On failure:** errors identify the failing cell (e.g., "Cell 3 failed"). Resubmit only the fixed cell (or fixed cell + remaining cells).

**Batching tool calls through eval:**

`tool.<name>(args)` calls from eval pass the same permission checks and tool-scoped rules as direct calls. Batch them in one cell to save round-trips only when all of these hold:
- The work needs several calls whose results you filter or aggregate in code (e.g., reading many files, searching and then reading the matches).
- Every batched tool is read-only and needs no approval: `read`, `search`, `find`, `ast_grep`, or `lsp` lookups.
- This session does not ask for approval on tool calls. Where it does, a nested call waits for approval inside the cell timeout (default 30 s) and can be cancelled before it runs; make direct calls instead.

Never batch `bash`, `edit`, `write`, or other side-effecting tools through eval: call them directly so approval, interruption, and backgrounding behave normally. `eval` itself cannot be called from inside a cell; add another cell to the same eval call instead. Skip eval when one direct call suffices.
</instruction>

<prelude>
{{#if py}}Python helpers run synchronously. Trailing options are keyword arguments.
```
display(value) → None
    Render a value in the current cell output.
print(value, ...) → None
    Print to the cell's text output.
read(path, offset?=1, limit?=None) → str
    Read file contents as text. offset/limit are 1-indexed line bounds.
write(path, content) → str
    Write content to a file (creates parent directories). Returns the resolved path.
append(path, content) → str
    Append content to a file. Returns the resolved path.
tree(path?=".", max_depth?=3, show_hidden?=False) → str
    Render a directory tree.
diff(a, b) → str
    Unified diff between two files.
env(key?=None, value?=None) → str | None | dict
    No args → full environment as dict. One arg → value of `key`. Two args → set `key=value` and return value.
output(*ids, format?="raw", query?=None, offset?=None, limit?=None) → str | dict | list[dict]
    Read task/agent output by ID. Single id returns text/dict; multiple ids return a list.
tool.<name>(args) → unknown
    Invoke any session tool by name. `args` is the tool's parameter object.
```
{{/if}}{{#if js}}JavaScript cells run in a QuickJS sandbox: standard JS only (JSON, Math, Date, Promise, Map/Set, typed arrays, regex). There is no `Bun`, `process`, `require`, `import`, `fetch`, `Buffer`, filesystem, or environment. Every file, network, or process effect goes through `tool.<name>(args)`, which runs the session tool with its normal permission checks. Trailing options are a final object literal.
```
display(value)
    Render a value in the current cell output. Objects become a JSON tree; { type: "image", mimeType, data } renders an image (data: base64 string or Uint8Array).
print(...values) / console.log|info|warn|error|debug(...values)
    Print to the cell's text output.
await read(path, { offset?, limit? }) → string
    Verbatim file text through tool.read. offset/limit are 1-indexed line bounds.
await write(path, content) → string
    Write a string through tool.write. Returns the path.
await tool.<name>(args) → string | { text, details?, images?, hasError? }
    Invoke any session tool by name, e.g. tool.find({ paths: ["src/**/*.ts"] }), tool.search({ pattern }), tool.bash({ command }).
await output(...ids, opts?) → string | object | list
    Read task/agent output by ID through tool.read.
await sort(text, { reverse?, unique? }) / await uniq(text, { count? }) / await counter(items, { limit?, reverse? })
    Line sorting, adjacent dedup, and frequency counts.
await sleep(ms); setTimeout(fn, ms) / clearTimeout(id)
    Timers end with the cell: a timer that has not fired when the cell finishes never runs.
```
`append`, `tree`, `diff`, and `env` are not available in JavaScript; they throw an error naming the `tool.*` call to use instead.{{/if}}
</prelude>

<output>
Cells render like a Jupyter notebook. `display(value)` renders non-presentable data as an interactive JSON tree. Presentable values (figures, images, dataframes, etc.) use their native representation.
</output>

<caution>
{{#if js}}- **js**: cells stop at their timeout and at a fixed memory limit; a timed-out cell keeps the JS state from earlier cells.
{{/if}}</caution>

<examples>
{{#if py}}```json
{
  "cells": [
    { "language": "py", "title": "imports", "timeout": 10, "code": "import json\nfrom pathlib import Path" },
    { "language": "py", "title": "load config", "code": "data = json.loads(read('package.json'))\ndisplay(data)" }
  ]
}
```{{/if}}{{#ifAll py js}}

{{/ifAll}}{{#if js}}```json
{
  "cells": [
    { "language": "js", "title": "summary", "reset": true, "code": "const data = JSON.parse(await read('package.json'));\ndisplay(data);\nreturn data.name;" }
  ]
}
```{{/if}}
</examples>
