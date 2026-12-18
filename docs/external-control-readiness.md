# External control readiness

This page lists the supported ways to control GJC from another process, and it is
the contract for ACP clients: the connection, saved sessions, cancellation, the
JetBrains Air and Paseo setups, and the release gates.

## SDK and ACP SDK

Two different things are called SDK in this repository:

- **The SDK** is GJC's own session machinery: the broker, the session WebSocket, and
  the `gjc sdk` commands. [SDK machine interfaces](./sdk.md) documents it.
- **The ACP SDK** is the official Agent Client Protocol library,
  `@agentclientprotocol/sdk`. The `catalog` in the root `package.json` pins its version.

ACP is a stdio protocol for editors. Behind it, GJC drives each session through the
SDK. For a bot or an orchestrator, use one of the other surfaces below.

## Supported surfaces

| Surface | Entrypoint | Use it when |
| --- | --- | --- |
| SDK session CLI | `gjc sdk session list|inspect|send|status|tail|close|retire` or `raw control|query|global` | A local script needs bounded, credential-free session operations. |
| Coordinator MCP | `gjc mcp-serve coordinator` | A controller needs multi-session orchestration, durable reports, or worktree-scoped lifecycle operations. |
| Managed adapter | Configured Telegram, Discord, or Slack integration | A provider renders session presentation through opaque Router attachments. |
| ACP | `gjc --mode acp` or `gjc acp` | An editor or ACP-compatible client supplies the session frontend. |

The session CLI resolves controls through `SessionRouter`, and lifecycle globals
through `SessionLifecycleService` and the Broker. It emits credential-free JSON; read
[SDK session CLI](./sdk-session-cli.md) before building a script.

The SDK WebSocket endpoint is private to SDK core, together with its endpoint records,
transport credentials, and raw session transports.
[SDK machine interfaces](./sdk.md) describes that ownership boundary.

`--mode rpc`, `--mode rpc-ui`, `--mode bridge`, and `gjc sdk serve` have been removed
and have no compatibility interface.

## ACP connection contract

This section is for authors of ACP clients. To build and test a change to GJC's own ACP
code, see [ACP local development](./acp-local-development.md).

### Protocol version and transport

- GJC speaks ACP protocol v1 and answers every `initialize` with `protocolVersion: 1`.
  ACP v2 is unsupported. The protocol version is independent of the ACP SDK's version:
  newer major versions of the library still serve v1.
- The client starts `gjc acp` and exchanges JSON-RPC 2.0 messages over stdin and stdout,
  one JSON object per line. GJC writes only protocol messages to stdout; diagnostics go
  to stderr.
- `initialize` comes first. GJC rejects any other request until an `initialize` has
  succeeded. A client may send further requests right after `initialize` without waiting
  for its reply.
- One message may be as large as `ACP_MAX_MESSAGE_BYTES` in
  `packages/coding-agent/src/modes/acp/acp-mode.ts`: the largest set of images
  a [prompt](#prompts) may carry, base64-encoded, plus 64 MiB for text and framing. A larger message ends the connection
  and the `gjc acp` process.
- The process also exits when the client closes stdin. Saved sessions stay available:
  start a new process and open them with `session/load` or `session/resume`.

### Advertised capabilities

The `initialize` response carries:

| Field | Value |
| --- | --- |
| `agentInfo` | `name` is `gajae-code`; `version` is the GJC version. |
| `agentCapabilities.loadSession` | `true` |
| `agentCapabilities.promptCapabilities` | `image` and `embeddedContext` |
| `agentCapabilities.mcpCapabilities` | `http` |
| `agentCapabilities.sessionCapabilities` | `list`, `fork`, `resume`, `close`, `delete` |
| `authMethods` | `agent` uses the credentials already stored on this machine. `terminal` opens the GJC TUI to add provider keys; it is offered when the client advertises `auth.terminal`. |
| `_meta.gjc.ephemeralSessions` | `true`: `session/new` accepts `_meta.gjc.ephemeral` for a temporary, in-memory session. See [SDK machine interfaces](./sdk.md). |

### Methods

| Method | Behavior |
| --- | --- |
| `initialize`, `authenticate` | Open the connection and confirm one of the advertised `authMethods`. |
| `session/new` | Creates a session in the absolute path `cwd`. |
| `session/load` | Opens a saved or live session and replays its history. |
| `session/resume` | Opens a saved or live session without replay. |
| `session/fork` | Copies a whole saved session into a new one. GJC announces no session cursors and refuses a `cursorId`. |
| `session/list` | Lists saved and live sessions; see [Session history](#session-history-sessionlist). |
| `session/close`, `session/delete` | End or delete a session started through ACP. For a session started in a terminal, `session/close` releases only the client's attachment, and `session/delete` is refused with `operation_prohibited`. |
| `session/set_mode`, `session/set_config_option` | Change the options in [Session options](#session-options). |
| `session/prompt` | Runs one turn; see [Prompts](#prompts). |
| `session/cancel` | Notification; see [Turn-end termination of owned work](#turn-end-termination-of-owned-work). |

GJC adds four extension requests:

| Method | Params | Behavior |
| --- | --- | --- |
| `session/set_model` | `sessionId`, `modelId` | Sets the `model` option. Returns `{}`. |
| `_gjc/sdk/global` | `operation`, `input` | Runs a broker operation. Session lifecycle changes are refused here; use the typed `session/*` methods. |
| `_gjc/sdk/control` | `sessionId`, `operation`, `input` | Runs a control operation on one session. |
| `_gjc/sdk/query` | `sessionId`, `query`, `input`, `cursor` | Runs a query on one session. |

`session/set_model` is a standard ACP request: when it fails, GJC returns a JSON-RPC error
(for example invalid input as `-32602`) rather than a result envelope. The `_gjc/sdk/*`
extension requests keep the result envelope on failure:
`{ "ok": false, "error": { "code", "message" } }`. See
[SDK machine interfaces](./sdk.md) for the operations.

### Requests GJC sends to the client

GJC calls back only for what the client advertises in `clientCapabilities`:

| Client capability | GJC then sends |
| --- | --- |
| `fs.readTextFile` | `fs/read_text_file` |
| `fs.writeTextFile` | `fs/write_text_file` |
| `terminal` | `terminal/create`, `terminal/output`, `terminal/wait_for_exit`, `terminal/kill`, `terminal/release` |
| `elicitation.form` | `elicitation/create` for `AskUserQuestion` selections and free-text prompts |

`session/request_permission` needs no capability. GJC sends it for gated tools in the
`prompt` permission mode, and for `AskUserQuestion` selections when the client has no form
elicitation. Such a client cannot receive free-text questions; they stay unanswered.
Declining or cancelling a form or a question also leaves it unanswered.

[ACP permission handling](./environment-variables.md#11-acp-permission-handling) lists the
permission modes and which setting wins.

### Workspaces and MCP servers

The absolute `cwd` of each request becomes the session workspace, so Git worktrees created
by the client work. GJC refuses requests that name `additionalDirectories`.

Clients supply MCP servers in `mcpServers` on `session/new`, `session/load`,
`session/resume`, and `session/fork`, at most 64 per session:

- A stdio server needs an absolute `command`.
- `args`, `env`, and `headers` may be left out when empty. An entry that still does not match the
  ACP schema gets the whole request refused with `-32602`.
- An HTTP server is reached over Streamable HTTP. GJC accepts the type `sse` too and
  connects to its URL over Streamable HTTP. A server that offers only the legacy HTTP+SSE
  transport is unsupported, which is why `initialize` advertises `http` alone.

The MCP configuration of a live session is immutable. Declarations sent while attaching to a
live session attach to the existing configuration. To change it, close the session and resume
it with the new servers. The `--mcp-config` CLI option is refused for ACP.

### Session options

Session responses list select options. Mode, Model, and Thinking carry the spec-defined
`category` (`mode`, `model`, `thought_level`), so a client can find models and thinking
levels without provider-specific metadata.

- **Mode** lists Default and Plan. Only `default` can be selected: an ACP session has no
  plan-mode lifecycle, so GJC refuses `plan` with `-32602`.
- **Model** lists models from providers with usable stored credentials
  (`providers.list/active`). A session host without that query gets the full catalog.
- **Model profiles** appear in **Model** as synthetic entries under a reserved namespace,
  such as `gajae-code/codex-eco` ("Codex Eco"). The session host lists a profile only when
  its providers have usable stored credentials. Selecting one switches the live session to
  the full profile. An active profile that has become unavailable stays visible as the
  current value; selecting it fails with the authentication-required error.
- **Preset** replaces the **Model** list when GJC was started with `--mpreset <id>`, or while
  a model profile is the session's active model. It shows the available presets. With
  `--mpreset`, new sessions start with that preset.

Profile and preset choices made over ACP last for the session. To persist one as
`modelProfile.default`, use `/model` in the TUI or `gjc --mpreset codex-eco --default`.

### Prompts

A prompt may contain text, images, resource links, and embedded resources. An embedded
binary resource must be an image. Audio is refused.

Text may take up to 256 KiB including framing; a longer prompt is refused with `-32602`.
Images may be up to 20 MiB each and 16 per prompt. (Images small enough to fit in the same
256 KiB as the text are exempt from the count.)

Each session runs one prompt at a time. A second `session/prompt` during an active turn gets
`-32603` with `data.code` `conflict`, and the active turn continues. Two cases differ in
timing:

- If a cancel is already pending, the new prompt waits up to five seconds for the cancelled
  turn to settle, then runs. If that turn has not settled by then, the new prompt gets
  `conflict`.
- A prompt sent while GJC is still publishing the last updates of the previous turn also gets
  `conflict`. Send it again.

### Errors

The connection stays open after each of these errors.

| Code | Cause | `data` |
| --- | --- | --- |
| `-32700` | A line is not JSON. The reply has `id: null`. | |
| `-32600` | The JSON is not a JSON-RPC request, notification, or response, or it is a batch. The reply has `id: null`. | The rejected message, except for a batch |
| `-32600` | A request arrived before a successful `initialize`: `ACP connection must be initialized before '<method>'`. | |
| `-32601` | GJC does not serve the method. | `method` |
| `-32602` | The params do not match the ACP schema. | One entry per invalid field |
| `-32602` | GJC refuses the input. | `code` is `invalid_input`, `unsupported`, or `unsupported_content`; `details` |
| `-32000` | The session needs provider credentials. | `code` is `authentication_failed`; `details` |
| `-32603` | Any other failure. | `code` and `details`, or `details` alone |

Branch on `data.code`, because `-32603` covers many causes, including `conflict`,
`not_found`, `unavailable`, `operation_prohibited`, and `terminal_uncertain`. An unknown
session id is `-32603` with `not_found`: ACP reserves `-32002` for resources named by a URI.

A failed turn reports `prompt_failed` or `prompt_deadline_exceeded` and adds `phase`,
`category`, and `retryability` (`transient`, `terminal`, or `unknown`). When `data` has an
`operatorMessage`, show it to the user.

Notifications get no reply. GJC logs their failures to stderr.

## ACP sessions

### Session history (`session/list`)

`session/list` returns the saved conversation history. It merges two sources: the broker
index (live sessions, and sessions active within the index retention window,
`DEFAULT_SESSION_RETENTION_MAX_AGE_MS`, 30 days) and every saved transcript that
`session/load` and `session/resume` can open. A conversation therefore stays listed after it
ages out of the index. `gjc sdk session list`, attach, and MCP use the broker's own
`session.list` and see index rows only.

- **Which transcripts.** With `cwd`, the managed session scope of that workspace; without
  `cwd`, every validated workspace scope under the agent's session root. GJC lists a
  transcript only when the `session.list` + `resolveSessionId` lookup behind load and resume
  finds exactly one valid file. It skips ambiguous, invalid, and identity-incomplete
  candidates, and a workspace whose scope cannot be resolved has no transcript rows. A failed
  scan of a resolved scope fails the request.
- **One row per session id.** An indexed session and its transcript share a row. The index
  decides the workspace: a transcript that the index records under another `cwd` is left out
  of this one. If an unindexed id is saved under two workspaces, the most recent copy is
  listed.
- **Ordering.** Newest last activity first. Activity is the latest of the transcript mtime,
  the index endpoint mtime, and the last idle update this connection observed, and it is
  reported as `updatedAt`. Rows with no recorded activity come last. Ties are ordered by
  session id.
- **Titles.** The title this connection last observed, else the index title, else the
  transcript title or its first user message (one line, at most 120 characters), else the
  session id.
- **Pagination.** Pages hold 50 rows. A request without `cursor` reads the index and scans
  the transcripts once, then serves every page from that immutable snapshot. Later activity
  appears in the next traversal. `nextCursor` is opaque, bound to the request's `cwd`,
  repeatable for retries, and valid for 15 minutes. A connection keeps at most 16 traversals
  and evicts the oldest. An expired, foreign-`cwd`, or malformed cursor is rejected with
  `invalid_input`.

### Loading and attaching

`session/load` replays text, thoughts, tool calls, and tool results. Images in old messages
are left out of the replay. Titles and update times that GJC sends as session updates are
advisory and belong to the running `gjc acp` process.

Interactive `gjc` sessions register with the broker, so `session/list` includes them.
Loading one that is live attaches to the running host: one session, driven from both the TUI
and the ACP client. [Terminal app integrations](./terminal-app-integrations.md#announcing-interactive-sessions)
explains who keeps control of a shared session.

### Turn-end termination of owned work

`session/cancel` stops the active turn. The abort scope decides what else stops:

| Scope | Effect |
| --- | --- |
| `turn` (default) | Stops the active turn only, like the SDK `turn.abort` default. Work the turn started (background Bash and task jobs, detached subagents) keeps running, and its completion can resume the root worker as a fresh turn. |
| `owned` | Also stops exactly the work that turn started. A client that ends a run this way leaves nothing running in the background. |

Choose `owned` per cancel with `_meta.gjc.abortScope: "owned"` on the notification, or for
the whole process with `GJC_ACP_ABORT_SCOPE=owned` in the agent environment. The notification
wins over the environment.

`session/cancel` is a notification, so the client sees its result on the pending
`session/prompt`:

- When the session host confirms the stop, the prompt settles with `stopReason: "cancelled"`,
  at most five seconds later.
- When the turn ended before the cancel took effect, the prompt settles with the turn's own stop
  reason, such as `end_turn` or `max_tokens`.
- When the host's answer is lost, GJC looks up the turn's real outcome and settles the prompt with
  it. If the outcome stays unknown, the prompt fails with `terminal_uncertain`, and new prompts get
  `conflict` until the old turn is known to have ended.
- With no active turn, the cancel has no effect. The host answers `no_active_turn`, which GJC
  only logs.

Each cancel is a C04 terminal abort with a fresh bounded idempotency key, so the host replays
the recorded result when the same abort is retried.

## JetBrains Air custom agent

Add GJC through Air's **Add Custom Agent** action, then edit the Air-managed `acp.json`. This
example starts the `opus-codex` model preset and allows tool calls without permission
prompts:

```json
{
  "agent_servers": {
    "Gajae-Local-Opus": {
      "command": "/absolute/path/to/gjc",
      "args": ["acp", "--mpreset", "opus-codex"],
      "env": {
        "GJC_ACP_PERMISSION_MODE": "always-allow"
      }
    }
  }
}
```

- **Model selector.** With only `["acp"]`, Air shows GJC's model list. With `--mpreset <id>`,
  it shows the model presets; see [Session options](#session-options).
- **Permissions.** `always-allow` lets the agent run gated tools, including shell commands,
  without an Air approval prompt. Omit `GJC_ACP_PERMISSION_MODE` or set it to `prompt` to
  approve each call.
- **MCP servers.** Configure them in Air, which passes them to GJC; see
  [Workspaces and MCP servers](#workspaces-and-mcp-servers).

Start a new Air task after changing `acp.json`. Restart Air if it reuses an agent process
that is already running.

## Paseo custom agent

[Paseo](https://github.com/getpaseo/paseo) runs GJC as a generic ACP provider.
`gjc setup paseo` writes the provider entry for you; see
[Terminal app integrations](./terminal-app-integrations.md#paseo). To write it by hand, add
this to `$PASEO_HOME/config.json` (default `~/.paseo/config.json`):

```json
{
  "version": 1,
  "agents": {
    "providers": {
      "gjc": {
        "extends": "acp",
        "label": "Gajae Code",
        "command": ["gjc", "acp"],
        "env": {
          "GJC_ACP_ABORT_SCOPE": "owned"
        }
      }
    }
  }
}
```

Restart the Paseo daemon (`paseo daemon restart`) after editing the config. Paseo then lists
**Gajae Code** in its provider picker.

With this `env` entry, Paseo's `stop` also ends owned subagents and background jobs; see
[Turn-end termination of owned work](#turn-end-termination-of-owned-work). `gjc setup paseo` leaves
the variable out, so add it to the installed entry if you want that behavior.

Sessions that Paseo starts (for example `paseo run --provider gjc/...`) and interactive `gjc`
sessions both appear in `session/list`, so Paseo's import flow can attach them. With the
off-by-default `paseo.autoImport` setting, GJC
[announces interactive sessions to Paseo](./terminal-app-integrations.md#announcing-interactive-sessions)
by itself.

## ACP conformance and Air release gates

**Conformance.** The `acp_conformance` CI job runs `bun run conformance:run` against
`gjc --mode acp`. It covers every `required_cases` entry of the external `acp-core-v1` corpus,
pinned to `acpx@0.13.0` at upstream commit `47dc1c56b20da3c248a4a1b5c5106f52e65e6594`. The
corpus is checked out outside this repository. A failure blocks the aggregate test status.

**Evidence.** Each CI run writes an ephemeral report under `$RUNNER_TEMP` and uploads it as a
build artifact with bounded retention. A release baseline,
`artifacts/acp-core-v1-conformance-baseline.json`, is promoted by hand, and only from a
successful pinned run for a release candidate.

**JetBrains Air.** Compatibility with Air is a versioned gate that a person must complete.
Before an Air release claim, work through `artifacts/acp-jetbrains-air-smoke.md` for the tested
Air and GJC builds, attach only redacted logs, and record the result with the release evidence.
CI must not fill in this checklist.

Both `artifacts/` files are local and untracked: `artifacts/` is test working space, see
AGENTS.md.

## Verification references

- `packages/coding-agent/test/sdk-*.test.ts`
- `packages/coding-agent/test/acp-*.test.ts`
- `packages/coding-agent/test/workflow-gate-broker.test.ts`
- `packages/coding-agent/test/workflow-gate-schema.test.ts`
