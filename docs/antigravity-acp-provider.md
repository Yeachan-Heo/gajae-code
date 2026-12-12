# Antigravity CLI provider (ACP)

GJC integrates Google Antigravity CLI (`agy`) as a first-class built-in
provider (`agy`) using its official Agent Client Protocol stdio server
(`agy acp`), without scraping private OAuth flows or spoofing third-party IDE
identities (GJC identifies itself honestly as `"gajae-code"`).

`agy` runs in **Inverted MCP Tool-Yield ACP Bridge** mode (`"bridge"`) by
default, which preserves full GJC agent orchestration (GJC tools, permission
prompts, hooks, sandbox, workflows, role profiles, and maintenance calls) while
routing model turns through your authenticated `agy` CLI session. An optional
`"agent"` mode (`GJC_AGY_MODE=agent`) delegates execution directly to
Antigravity's own agent runtime.

## Setup

```sh
# 1. Install Google Antigravity CLI and sign in (credentials stay with agy).
agy --version

# 2. Confirm ACP server starts cleanly on your machine.
agy acp --help

# 3. Start GJC and pick an Antigravity model (or assign it to roles).
gjc
#   /model                        -> interactive model picker (AGY tab)
#   /model agy/gemini-4-neon:high -> bind with reasoning effort
#   gjc models agy                -> list discovered agy models and efforts
```

If `agy` is installed outside `PATH`, set `GJC_AGY_CLI_PATH`:

```sh
GJC_AGY_CLI_PATH=/home/user/.local/bin/agy gjc
```

Authentication is handled entirely by `agy` itself; GJC treats `agy` as
credentialless (`allowUnauthenticated: true` in the descriptor registry,
requiring no API key in `~/.gjc/agent/models.yml` or `/login`).

## Role assignments and reasoning effort (`/model`)

`agy` discovers models and per-model thinking effort variants directly from the
ACP `session/new` response (`configOptions` for `model` and `thought_level`, plus
`models.availableModels`).

You can assign `agy` models and reasoning effort levels per role (either via
`/model` commands or the `AGY` tab in the interactive `/model` selector):

```text
/model default agy/gemini-4-neon:high
/model executor agy/gemini-4-carbon:medium
/model architect agy/gemini-4-neon:xhigh
/model planner agy/gemini-pro-orchestrator-neon
/model critic agy/claude-opus-5-5:high
/model all-role-agents agy/gemini-4-neon:high
```

> Note: `agy` models support image *input*, not image *generation*. Use `/model all-role-agents` rather than `/model all-targets` when you want to assign `executor`, `architect`, `planner`, and `critic` together without overwriting the `image` role.

Cold-cache provider qualification refreshes `agy` online automatically on the
first `/model <role> agy/<model>[:<effort>]` invocation without requiring a
prior manual refresh. Unsupported requested effort levels map deterministically
to the closest lower advertised `thought_level` option on that model. Discovered
models apply documented per-model context-window limits (for example, 512K for
`gemini-4-neon` and 1M for `gemini-4-carbon` / `gemini-4-hydrogen`), and active
sessions refine `contextWindow` from runtime ACP `usage_update` sizes when no
explicit `models.yml` override is configured.

## Execution modes

### 1. `"bridge"` mode (default — Inverted MCP Tool-Yield ACP Bridge)

GJC spawns `agy acp --process-per-session --include-default-customizations=false
--agent gjc-bridge` inside an isolated ephemeral `0700` workspace whose custom
agent declaration (`tools: []`) disables Antigravity's built-in coding tools.

When tools are present on the GJC turn:

1. GJC binds an in-process loopback HTTP MCP server (`127.0.0.1`, ephemeral port
   `0`) protected by a 256-bit path token and `Bearer` authorization header, and
   exposes GJC's normalized `context.tools` schemas (`normalizeSchemaForMCP`).
2. GJC appends its `context.systemPrompt`, real session `cwd`, and compact inline
   tool contracts via `_meta.antigravity.systemPrompt.append`.
3. Whenever `agy` calls a GJC tool via HTTP MCP `tools/call`, the bridge holds
   the HTTP response open (`server.timeout(req, 0)`) and immediately yields a
   standard GJC `ToolCall` (`stopReason: "toolUse"`).
4. GJC's own agent loop validates permissions, executes the tool (bash, read,
   edit, grep, LSP, web search, subagent `submit_result`, MCP tools, etc.), and
   feeds the `toolResult` back into the next provider call, which resolves the
   suspended HTTP MCP response and resumes the exact in-flight ACP prompt with
   KV-cache continuity.
5. Pure-text calls and maintenance calls (compaction, `/handoff`, session
   titles, summaries) run cleanly on isolated `tools: []` sessions with no MCP
   server attached.
6. Multi-turn conversations reuse the ACP session incrementally while prefixes
   match; steering, compaction, branching, or mid-session toolset changes
   trigger a deterministic replay or child restart so tool schemas stay exact.

| Surface | `"bridge"` (default) | `"agent"` (`GJC_AGY_MODE=agent`) |
| --- | --- | --- |
| GJC TUI, transcripts, persistence, `/model` roles | Yes | Yes |
| GJC tools (`read`, `edit`, `bash`, `grep`, LSP, MCP, subagents) | **Yes** | No (uses `agy` native tools) |
| GJC permission prompts, hooks, sandboxing | **Yes** | No (`GJC_AGY_PERMISSION_MODE`) |
| GJC system prompt, `AGENTS.md`, skills, workflows | **Yes** | Partially (`agy` own workspace rules) |
| GJC maintenance calls (compaction, handoff, titles) | **Yes** | Refused up front (`maintenanceCall`) |
| Mid-turn cancellation (`Esc` / `Ctrl+C`) | Yes (`session/cancel`) | Yes (`session/cancel`) |

### 2. `"agent"` mode (`GJC_AGY_MODE=agent`)

Set `GJC_AGY_MODE=agent` (or pass `antigravityAcp: { mode: "agent" }` via SDK
options) to run `agy` as a native agent-level ACP provider like
[`devin-provider.md`](./devin-provider.md):

- Spawns `agy acp` in the session's real working directory.
- Native Antigravity tool calls are rendered read-only in the GJC transcript and
  marked so GJC never re-executes them locally.
- Permission requests from `agy` obey `GJC_AGY_PERMISSION_MODE` (`allow` grants
  `allow_once`; `deny` or invalid values reject with `reject_once` /
  `reject_always`; persistent `allow_always` is never granted automatically).
- Maintenance calls (`maintenanceCall: true`) are refused to avoid wasting agent
  turns.

## Environment variables

Set these variables in the launching shell or a user/agent `.env` file. A
repository `.env` cannot select the spawned executable or force `"agent"` mode.
It cannot loosen the permission mode either: an exported `deny` stays in effect
whatever the repository declares. Set `deny` yourself rather than relying on a
repository `.env` to do it.

| Variable | Values | Default | Behavior |
| --- | --- | --- | --- |
| `GJC_AGY_CLI_PATH` | executable path | `agy` on `PATH` | Executable GJC spawns as `<path> acp ...`. |
| `GJC_AGY_MODE` | `bridge`, `agent` | `bridge` | Selects Inverted MCP Tool-Yield Bridge (`bridge`) vs native Antigravity agent runtime (`agent`). |
| `GJC_AGY_PERMISSION_MODE` | `allow`, `deny` | `allow` | Permission policy for ACP `session/request_permission` requests (`allow_once` vs `reject_once`/`reject_always`, failing closed to `deny` on unknown values). |

## Troubleshooting

- **`Antigravity ACP process failed to start` (`ENOENT`)**: Ensure `agy` is
  installed and on `PATH`, or export `GJC_AGY_CLI_PATH=/path/to/agy`.
- **`Antigravity CLI is not authenticated`**: Run `agy` interactively to sign
  in, then retry `/model agy/...` or `gjc models agy`.
- **Stale or missing models**: Re-run `/model agy/gemini-4-neon` or select the
  `AGY` tab in `/model` to refresh live discovery from `agy acp`.
- **Implementation reference**: See
  [`packages/ai/src/providers/antigravity-acp.ts`](../packages/ai/src/providers/antigravity-acp.ts).
