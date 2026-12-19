# Antigravity CLI provider (ACP)

GJC integrates Google Antigravity CLI (`agy`) as the built-in provider `agy`. It talks to the
CLI's official Agent Client Protocol server (`agy acp`) and identifies itself as `"gajae-code"`.
`agy` handles authentication itself. GJC stays out of its private OAuth flow and needs no API key in
`~/.gjc/agent/models.yml` and no `/login` (`allowUnauthenticated: true` in the descriptor registry).

The provider has two [execution modes](#execution-modes). In `bridge` mode, the default, `agy`
supplies the model turns and GJC runs the tools. In `agent` mode, Antigravity's own agent runtime
does the work.

## Setup

```sh
# 1. Install Google Antigravity CLI and sign in (credentials stay with agy).
agy --version
agy login                  # or: agy login --no-browser (over SSH / headless)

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

## Models, roles, and reasoning effort

GJC discovers the models and their thinking levels from the ACP `session/new` response
(`configOptions` for `model` and `thought_level`, plus `models.availableModels`). The first
`/model <role> agy/<model>[:<effort>]` refreshes this list online when the cache is empty.

Assign models and effort levels per role with `/model`, or in the `AGY` tab of the interactive
selector:

```text
/model default agy/gemini-4-neon:high
/model executor agy/gemini-4-carbon:medium
/model architect agy/gemini-4-neon:xhigh
/model planner agy/gemini-pro-orchestrator-neon
/model critic agy/claude-opus-5-5:high
/model all-role-agents agy/gemini-4-neon:high
```

- **Roles.** `/model all-role-agents` assigns `executor`, `architect`, `planner`, and `critic`
  together. Prefer it to `/model all-targets`, which also overwrites the `image` role: `agy` models
  accept image *input* but do not generate images.
- **Effort.** An effort level the model does not advertise maps to the closest lower advertised
  `thought_level`, or to the lowest one when none is lower.
- **Context window.** Discovered models start with their documented limit (for example, 512K for
  `gemini-4-neon` and 1M for `gemini-4-carbon` / `gemini-4-hydrogen`). Active sessions refine
  `contextWindow` from the sizes in ACP `usage_update`. An explicit `models.yml` override wins.

## Execution modes

| Surface | `"bridge"` (default) | `"agent"` (`GJC_AGY_MODE=agent`) |
| --- | --- | --- |
| GJC TUI, transcripts, persistence, `/model` roles | Yes | Yes |
| GJC tools (`read`, `edit`, `bash`, `grep`, LSP, MCP, subagents) | **Yes** | No (uses `agy` native tools) |
| GJC permission prompts, hooks, sandboxing | **Yes** | No (`GJC_AGY_PERMISSION_MODE`) |
| GJC system prompt, `AGENTS.md`, skills, workflows | **Yes** | Partially (`agy` own workspace rules) |
| GJC maintenance calls (compaction, handoff, titles) | **Yes** | Refused up front (`maintenanceCall`) |
| Mid-turn cancellation (`Esc` / `Ctrl+C`) | Yes (`session/cancel`) | Yes (`session/cancel`) |

### Bridge mode (Inverted MCP Tool-Yield ACP Bridge)

GJC spawns `agy acp --process-per-session --include-default-customizations=false
--agent gjc-bridge` inside an isolated ephemeral `0700` workspace. The custom agent declared there
(`tools: []`) disables Antigravity's built-in coding tools. For a turn with tools:

1. GJC binds an in-process loopback HTTP MCP server (`127.0.0.1`, ephemeral port `0`) and exposes
   its normalized `context.tools` schemas (`normalizeSchemaForMCP`). A 256-bit token in the URL path
   protects the server. `agy` also receives it as a `Bearer` authorization header, and a wrong header
   is refused.
2. GJC appends its `context.systemPrompt`, the real session `cwd`, and compact inline tool contracts
   via `_meta.antigravity.systemPrompt.append`.
3. When `agy` calls a GJC tool via HTTP MCP `tools/call`, the bridge holds the HTTP response open
   (`server.timeout(req, 0)`) and yields a standard GJC `ToolCall` (`stopReason: "toolUse"`).
4. GJC's agent loop validates permissions, executes the tool (bash, read, edit, grep, LSP, web
   search, subagent `submit_result`, MCP tools, etc.), and passes the `toolResult` to the next
   provider call. That call completes the held HTTP response and resumes the same in-flight ACP prompt
   with KV-cache continuity.

Pure-text and maintenance calls (compaction, `/handoff`, session titles, summaries) run on isolated
`tools: []` sessions without an MCP server.

Conversations reuse the ACP session while their prefixes match. Steering, compaction, branching, or a
mid-session toolset change triggers a deterministic replay or a child restart, so tool schemas stay
exact.

### Agent mode

Set `GJC_AGY_MODE=agent`, or pass `antigravityAcp: { mode: "agent" }` in the provider stream options. GJC then
spawns `agy acp` in the session's real working directory and treats it as an agent-level provider.
[Devin CLI provider](./devin-provider.md#what-applies-to-a-devin-turn) explains what that means for
tool calls, which appear read-only in the transcript, and for maintenance calls, which are refused.

## Environment variables

Set these variables in the launching shell or a user/agent `.env` file. A
repository `.env` cannot select the spawned executable or force `"agent"` mode.
It cannot loosen the permission mode either: an exported `deny` stays in effect
whatever the repository declares. Set `deny` yourself rather than relying on a
repository `.env` to do it.

| Variable | Values | Default | Behavior |
| --- | --- | --- | --- |
| `GJC_AGY_CLI_PATH` | executable path | `agy` on `PATH` | Executable GJC spawns as `<path> acp ...`. |
| `GJC_AGY_MODE` | `bridge`, `agent` | `bridge` | Selects the execution mode. |
| `GJC_AGY_PERMISSION_MODE` | `allow`, `deny` | `allow` | Answers `agy`'s ACP `session/request_permission` requests. |

In `agent` mode, the permission policy covers Antigravity's native tools. In `bridge` mode, it covers
only `agy`'s request to call the GJC tool server; GJC's own permission checks then apply to the tool.

- `allow` grants `allow_once`. GJC never grants the persistent `allow_always`.
- `deny`, or any unknown value, answers `reject_once` or `reject_always`.
- A request that offers no matching option is answered `cancelled`.

## Troubleshooting

- **`ENOENT` or `not found`, followed by `Install Antigravity CLI`**: Install `agy` and put it on
  `PATH`, or export `GJC_AGY_CLI_PATH=/path/to/agy`.
- **`Antigravity CLI is not authenticated`**: Run `agy login` (or `agy login --no-browser` over
  SSH / headless) or `agy acp --login`, or set `GEMINI_API_KEY`. Then retry `/model agy/...` or
  `gjc models agy`.
- **`Antigravity ACP process exited with code …`**: The CLI crashed; the stderr tail is included in
  the message.
- **Stale or missing models**: Re-run `/model agy/gemini-4-neon` or select the `AGY` tab in `/model`
  to refresh live discovery from `agy acp`.

The implementation is in
[`packages/ai/src/providers/antigravity-acp.ts`](../packages/ai/src/providers/antigravity-acp.ts);
[Connection code](./acp-local-development.md#connection-code) describes the part it shares with the
Devin provider.
