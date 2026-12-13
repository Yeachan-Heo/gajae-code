# Devin CLI provider (ACP)

GJC can drive [Devin CLI](https://docs.devin.ai/cli) as a selectable provider through
`devin acp`, the CLI's Agent Client Protocol server. That server is the only programmatic
interface Devin CLI exposes: Devin publishes no model-inference endpoint, and its CLI
credentials cannot be reused for arbitrary inference requests.

`devin` is therefore an **agent-level provider**: each turn runs a complete agent with its own
tools, rules, and conversation history. This page explains what that means for tools,
permissions, maintenance, and billing.

## Setup

```sh
# 1. Install Devin CLI and authenticate (credentials stay with Devin).
#    https://docs.devin.ai/cli
devin auth login

# 2. Confirm the CLI is reachable. GJC spawns `devin acp` over stdio.
devin models list

# 3. Start GJC and pick a Devin model.
gjc
#   /model          -> provider model picker
#   gjc models      -> non-interactive model list
```

If `devin` is not on `PATH`, point GJC at the executable:

```sh
GJC_DEVIN_CLI_PATH=/opt/devin/bin/devin gjc
```

## Models

The model list comes from the `model` config option of the ACP session, so it follows your Devin
account and enterprise allowlists. GJC applies your selection with
`session/set_config_option`, also when you switch models mid-session.

`adaptive` is the default until you choose a model
([Devin's recommended default](https://docs.devin.ai/cli/adaptive)). Enterprise organizations can
disable it.

Selecting a model the account does not offer fails with an error that names the model. GJC never
substitutes another, possibly more expensive, model.

## What applies to a Devin turn

| Surface | Applies? |
| --- | --- |
| GJC TUI, transcript rendering, session persistence, resume | Yes |
| Provider/model selection (`/model`, `gjc models`, role profiles) | Yes |
| Cancelling a turn (Esc/Ctrl+C) | Yes: GJC sends ACP `session/cancel` |
| Devin's own tool calls shown in the transcript | Yes, read-only |
| Image attachments | When Devin advertises image prompts (`promptCapabilities`). Otherwise a visible note in the prompt replaces the attachment. |
| GJC tools (bash, read, edit, grep, task, web search, LSP, …) | **No**: Devin runs its own tools |
| GJC skills, workflows (`deep-interview`, `ralplan`, `ultragoal`, `autoresearch`), role agents, hooks, `AGENTS.md` guidance | **No**: they are not sent to Devin |
| GJC permission prompts | **No**: see [Permissions](#permissions) |
| GJC context compaction, handoff, branch summaries | **No**: see [Maintenance and utility calls](#maintenance-and-utility-calls) |
| GJC token accounting, cost display, context-window pressure | **No**: see [Billing](#billing) |

### Tools and conversation history

With an ordinary provider, the model returns tool calls and GJC executes them. An ACP agent
executes its tools itself and reports them to the client. GJC renders Devin's `tool_call` and
`tool_call_update` notifications as read-only transcript entries and ends the turn with a normal
stop, so each Devin tool call runs once. The arguments of each entry carry its ACP identity under
an `_acp` key (`toolCallId`, `kind`, `status`).

Devin owns the conversation history and manages its own context. GJC forwards only your newest
message. Devin applies its own rules: `AGENTS.md`, `.devin/` rules and skills, and the MCP servers
you configured with `devin mcp`.

### Maintenance and utility calls

GJC also sends work other than turns to a provider: context compaction, handoff generation, branch
summaries, and utility generations such as session titles, commit messages, and prompt suggestions.
GJC refuses to send these to Devin, because a full agent run would spend your Devin quota on them.
A Devin request needs a session identity and a user message.

- **Manual maintenance** (`/compact`, `/handoff`, branch summaries) reports the refusal. Switch to a
  non-Devin model (`/model`) for that operation.
- **Automatic compaction** can be reached when GJC's own transcript grows long. GJC skips it quietly
  when every model it could use is an agent-level provider. It still runs when a text model is
  reachable (for example, the default role resolves to one while the session is on Devin), or when a
  `session_before_compact` extension hook supplies the summary.

## Permissions

Devin asks the ACP client, GJC, before it runs the operations its own permission policy gates. GJC
answers from `GJC_DEVIN_PERMISSION_MODE`:

| Value | Answer |
| --- | --- |
| unset / `allow` (default) | `allow_once`. GJC never grants a persistent approval on its own. |
| `deny` | `reject_once`, or `reject_always` when that is the only refusal offered. |
| any other value | The same as `deny`. |

When Devin offers no option that matches the policy, GJC answers `cancelled`.

The default lets Devin work autonomously. Set `GJC_DEVIN_PERMISSION_MODE=deny` for untrusted
repositories. Devin's own permission mode (`devin --permission-mode`, `DEVIN_PERMISSION_MODE`)
decides which operations ask at all.

Set `GJC_DEVIN_CLI_PATH` and `GJC_DEVIN_PERMISSION_MODE` in the launching shell
or a user/agent `.env` file. A repository `.env` cannot select the spawned
executable or loosen the permission mode: an exported `deny` stays in effect
whatever the repository declares. Set `deny` yourself rather than relying on a
repository `.env` to do it.

## Billing

Devin usage is billed to **your Devin account** (quota/credits or ACUs, depending on your plan). GJC
records zero cost and no token usage for Devin turns. Use Devin's `/usage` or `/session-stats` inside
a Devin session to see them.

## Troubleshooting

| Symptom | Cause and fix |
| --- | --- |
| Provider shows no models | Devin CLI missing, unauthenticated, or off `PATH`. Run `devin auth login`; set `GJC_DEVIN_CLI_PATH` if needed. |
| `Devin CLI is not authenticated` | GJC reached the CLI but it has no credentials. Run `devin auth login` (or set `WINDSURF_API_KEY` for enterprise builds). |
| `Devin account does not offer model "<id>"` | The model is not in your account's allowlist. Run `devin models list` or pick a discovered model. |
| `Devin ACP process exited with code …` | The CLI crashed; the stderr tail is included in the message. |
| Turn stalls then errors | The agent stopped sending updates within the stream idle timeout. Check `devin doctor`/`devin --version`. |
| Error naming maintenance calls | See [Maintenance and utility calls](#maintenance-and-utility-calls). |

## Implementation notes

- Provider id `devin`, API `devin-acp`, implemented in `packages/ai/src/providers/devin-acp.ts`. It
  shares its connection code with the Antigravity provider; see
  [Connection code](./acp-local-development.md#connection-code).
- GJC runs one `devin acp` child process per session and working directory, reuses it across turns,
  and kills it at session teardown (`providerSessionState`). `/move` therefore starts a fresh ACP
  session in the new directory, with a new Devin conversation history, and closes the previous child.
- Two limits apply to a repository `.env`. Loader settings it declares, such as `NODE_OPTIONS` or
  `PYTHONPATH`, are not passed to the child. If it declares `DEVIN_PERMISSION_MODE`, Devin starts in
  `normal` mode unless the launching shell exports a different value. A variable reference in that
  declaration always gives `normal`. A mode set only in a user/agent `.env` file applies when the
  repository does not declare one.
- GJC never reads or stores Devin credentials.

See also: [Models and providers](./models.md),
[Environment variables](./environment-variables.md).
