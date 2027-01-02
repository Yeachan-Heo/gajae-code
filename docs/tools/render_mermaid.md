# render_mermaid

> Convert Mermaid source into terminal-friendly ASCII/Unicode text.

## Source
- Entry: `packages/coding-agent/src/tools/render-mermaid.ts`
- Model-facing prompt: `packages/coding-agent/src/prompts/tools/render-mermaid.md`
- Key collaborators:
  - `packages/utils/src/mermaid-ascii.ts` — lazy wrapper around the native render binding.
  - `packages/coding-agent/src/tools/descriptors.ts` — tool registration and enablement gate.
  - `packages/coding-agent/src/sdk/session.ts` — session-facing artifact allocation hook.
  - `packages/coding-agent/src/session/session-manager.ts` — persistent-session artifact path allocation.
  - `packages/coding-agent/src/session/artifacts.ts` — artifact filename generation and writes.
- Related user/runtime doc: `docs/render-mermaid.md`

## Inputs

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `mermaid` | `string` | Yes | Mermaid source text. Schema example: `graph TD; A-->B`. |
| `config` | `object` | No | Optional renderer options. Sanitized before rendering; numeric fields are floored and clamped to `>= 0`. |

`config` fields:

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `useAscii` | `boolean` | No | `true` for plain ASCII, `false`/omitted for Unicode box-drawing output. Passed through unchanged. |
| `paddingX` | `number` | No | Horizontal spacing. `Math.floor`, then `Math.max(0, value)`. |
| `paddingY` | `number` | No | Vertical spacing. `Math.floor`, then `Math.max(0, value)`. |
| `boxBorderPadding` | `number` | No | Inner box padding. `Math.floor`, then `Math.max(0, value)`. |

## Outputs
The tool returns a single text content block:

- inline body: rendered diagram text
- optional trailer: `Saved artifact: artifact://<id>` when artifact storage is available

`details` may include:

- `artifactId?: string`
- `meta?: OutputMeta` with `artifactFailureDiagnostic` when the artifact save failed or timed out

No image path, SVG, PNG, or binary payload is returned. Stored artifacts are plain text `.log` files; artifact filenames are allocated as `<id>.render_mermaid.log` by `packages/coding-agent/src/session/artifacts.ts`.

## Flow
1. `RenderMermaidTool.execute()` in `packages/coding-agent/src/tools/render-mermaid.ts` receives `mermaid` and optional `config`.
2. `sanitizeRenderConfig()` normalizes `paddingX`, `paddingY`, and `boxBorderPadding` to non-negative integers; `useAscii` is passed through.
3. The tool calls `renderMermaidAscii()` from `@gajae-code/utils`.
4. `packages/utils/src/mermaid-ascii.ts` calls `renderMermaidAscii()` from `@gajae-code/natives` on first use.
5. The tool optionally asks the session for an artifact slot with `allocateOutputArtifact("render_mermaid")` inside the shared bounded artifact operation.
6. If a path and id are returned, `publishExplicitArtifactText()` persists the full rendered text to that file.
7. The tool returns the rendered text, plus an `artifact://` line and `details.artifactId` when persistence succeeded. When allocation or publication fails or exceeds the one-second save limit, it returns the rendered text with an `Artifact storage failed: ...` notice, no artifact link, and `details.meta.truncation.artifactFailureDiagnostic`.

## Modes / Variants
- Default render: Unicode box-drawing output when `config.useAscii` is omitted or false.
- ASCII render: plain ASCII output when `config.useAscii` is true.
- Pathname-backed artifact directory: artifact text is written when `allocateOutputArtifact()` returns a path and an id.
- Managed artifact store or ephemeral session: no path is returned, so no artifact is written or cited; the inline text result is still returned.

## Side Effects
- Filesystem
  - May publish one session artifact through `publishExplicitArtifactText()`.
  - Artifact filename format is `<id>.render_mermaid.log`.
- Session state (transcript, memory, jobs, checkpoints, registries)
  - Consumes the session artifact allocator hook.
  - Returns `details.artifactId` only for an artifact it wrote.

## Limits & Caps
- No tool-local retry, truncation, or streaming path; artifact allocation and publication are bounded by the shared one-second/eight-operation artifact save limit.
- Numeric config fields are quantized to integers with `Math.floor()` and clamped to `0` minimum in `sanitizeRenderConfig()`.
- Renderer implementation is vendored under `crates/pi-natives/src/mermaid/` from the pinned upstream source revision; accepted output differences are recorded in the native golden ledger.
- The tool is registered as discoverable and gated by `renderMermaid.enabled` in `packages/coding-agent/src/tools/descriptors.ts`.

## Errors
- `renderMermaidAscii()` is not wrapped in a local `try/catch`; renderer exceptions propagate out of `execute()`.
- Invalid Mermaid syntax therefore fails the tool call rather than returning partial output.
- Artifact allocation failures no longer fail the call: the tool catches them and returns the diagram with the generic `Artifact storage failed: ...` notice and no artifact link.
- Artifact write failures and saves that exceed the one-second limit are caught the same way and are not retried.

## Notes
- The tool summary string says `Render a Mermaid diagram to an image`, but the implementation and prompt both produce text, not images.
- Despite the name, this tool does not use Puppeteer, browser rendering, or Mermaid CLI; its Rust native binding loads lazily on first render.
- `docs/render-mermaid.md` covers operator-facing behavior and enablement; keep this file focused on the tool contract and runtime path.
