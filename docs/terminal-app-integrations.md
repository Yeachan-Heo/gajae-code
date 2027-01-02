# Terminal app integrations (Paseo · Orca · T3 Code · Herdr · Tern)

GJC is a terminal-first coding agent, but it does not have to be the outermost window. Five external
"agent shells" — desktop/mobile orchestrators and agent-aware multiplexers that run agents for you —
can host GJC today, at different levels of support.

| Host | Support | How GJC is driven | Setup |
| --- | --- | --- | --- |
| [Paseo](https://paseo.sh) | ★★★★★ | ACP provider (`gjc acp`), managed by GJC's own installer | [`gjc setup paseo`](#paseo) |
| [Orca](https://onorca.dev) | ★★★☆☆ | Override a built-in agent's command with `gjc`, or run `gjc` directly in the worktree terminal | [manual workaround](#orca) |
| [T3 Code](https://t3.codes) | ★★★☆☆ (experimental) | No built-in GJC harness upstream yet; drive GJC beside it | [read this first](#t3-code) |
| [Herdr](https://herdr.dev) | ★★★☆☆ | Run `gjc` in a Herdr pane or terminal; GJC reports its lifecycle state to Herdr automatically | [none required](#herdr) |
| [Tern](https://github.com/stencil-hq/tern) | ★★★☆☆ | Native `gjc` chat, plus a custom stdio agent that runs `gjc acp` | [register the agent](#tern) |

Ratings describe how much of GJC's surface the host actually reaches — model/mode pickers, permission
prompts, cancel semantics, session listing — not how good the host is.

---

## Paseo

[Paseo](https://github.com/getpaseo/paseo) is an ACP client, and GJC's ACP surface is
conformance-tested against the pinned external `acpx@0.13.0` `acp-core-v1` corpus, so this is the
deepest integration GJC has with any external app.

### Install

```sh
gjc setup paseo             # register GJC in $PASEO_HOME/config.json (default ~/.paseo/config.json)
paseo daemon restart        # Paseo caches config in a long-lived daemon
paseo provider ls           # gjc must read `available`, not `error`
```

GJC is also proposed for Paseo's in-app ACP provider catalog ([getpaseo/paseo#3471](https://github.com/getpaseo/paseo/pull/3471)), which
would make even this command unnecessary for new users.

`gjc setup paseo` writes exactly one provider entry — an absolute `gjc acp` command,
`GJC_ACP_PERMISSION_MODE=prompt`, and the `acp` base — under `agents.providers.gjc`, and it bridges
Paseo's orchestration skills into GJC skill discovery. Paseo owns those files, so every write is
conservative:

- a round-trip fidelity self-check refuses to touch a config GJC cannot reproduce byte-for-byte;
- publication is guarded by a compare-and-swap, with a mode-0600 backup beside the original
  (`$PASEO_HOME/config.json`, default `~/.paseo/config.json`, holds a credential that never reaches
  stdout, stderr, `--json`, or a diff);
- a durable, credential-free intent record makes an interrupted run recoverable;
- the Paseo daemon is never restarted for you.

### Verify and roll back

```sh
gjc setup paseo --check          # diagnose: pass / stale / drift / skipped
gjc setup paseo --check --json   # machine-readable, exit code carries the verdict
gjc setup paseo --remove         # roll back only what GJC itself created
```

`--remove` deletes a key only when GJC's own provenance ledger recorded creating it *and* the value
still matches what GJC wrote, so a hand-edited entry always survives. `~/.agents/skills` is treated as
read-only.

### Extra providers for model profiles

```sh
gjc setup paseo --mpreset codex-eco    # registers an additional `gjc-codex-eco` provider
```

Model profiles are also selectable without a second provider: GJC advertises each usable profile to
ACP clients as a synthetic model under the reserved `gajae-code/<profile>` namespace (e.g.
`gajae-code/codex-eco`), so Paseo's ordinary **Model** picker can switch profiles for the live session.

### Announcing interactive sessions

An interactive `gjc` session can be driven from the terminal and Paseo at the same time. Paseo prompts
reach the running session, and assistant text, thinking, and tool calls stream back to the client that
submitted them. Paseo 0.7.2 does not render GJC's running/idle metadata, so its displayed status may
remain `idle` during terminal work. Automatic announcement is **opt-in and off by default**:

```sh
gjc config set paseo.autoImport true    # or Settings → Interaction → "Announce Sessions to Paseo"
```

When a registered GJC provider and a reachable Paseo daemon are available, startup runs the equivalent
of:

```sh
paseo import --provider <provider-key> --cwd /path/to/repo <session-id>
```

The base `gjc` provider is preferred, then the first enabled `gjc-<preset>`. GJC verifies broker
liveness before importing, retries an unavailable daemon every 30 seconds for about ten minutes, and
cancels pending or active work when the setting is disabled in the running Settings UI. Duplicate
imports and password-required daemons are quiet skips; export `PASEO_PASSWORD` for a protected daemon.
Other import failures appear as a nonblocking status and in the debug log.

When the live session has an active model preset, the base provider inherits that session's preset
in the ACP **Preset** picker; a separate `gjc-<preset>` provider is not required. A configured default
alone does not turn a session using a directly selected model into a preset session.

Primary control follows the host's startup surface, not the latest attachment. A CLI-started session
keeps terminal permission prompts and UI; attaching Paseo does not grant it authority to close or
delete the underlying session. A Paseo/SDK-started host keeps ACP provider and lifecycle authority
when Paseo reloads or reconnects. Secondary clients can still submit prompts and change the model
preset; per-turn prompt and cancellation ownership is unchanged.
ACP attachments require the host's `runtime.capabilities` response to include this startup-surface
provenance; restart an older host before attaching so ownership is never inferred from an incomplete
capability response.

That boundary is observable. Closing a CLI-primary session from the editor ends your attachment —
providers, subscriptions and any in-flight turn are released — while the terminal session itself keeps
running; a prompt sent afterwards fails instead of reaching the host. Deleting one is refused rather
than silently ignored, because the deletion would never happen. Close and delete the session from its
own terminal, or from the client that started it.

### Lifecycle: GJC creates, you delete

GJC adds one Paseo entry per new session and never deletes or rewrites it. `gjc -c` preserves the
session id and reuses its imported entry. Ended sessions remain listed until you prune them:

```sh
paseo ls                  # find the stale ids
paseo delete <agent-id>
```

Leave `paseo.autoImport` off to manage imports manually. `paseo run --provider gjc` and manual imports
work regardless of the setting.

### Run it

```sh
paseo run --provider gjc --cwd /path/to/repo --wait-timeout 3m "your prompt"
paseo logs <agent-id>     # rendered transcript
paseo ls                  # running / idle / error
paseo stop <agent-id>     # ACP session/cancel
paseo delete <agent-id>
```

Paseo lists **Gajae Code** with GJC's model catalog (filtered to providers with usable stored
credentials), modes, and thinking levels, because GJC emits the spec-defined `category` on the
`mode`, `model`, and `thought_level` select options. See
[Session options](./external-control-readiness.md#session-options) for what each one accepts.

### Cancel semantics

`paseo stop` sends an ACP `session/cancel`, which by default stops **only the current turn** — owned
background work (subagents, background jobs) keeps running. To make a stop terminate exactly the work
GJC owns, add to the provider's `env` entry and restart the Paseo daemon:

```json
"env": { "GJC_ACP_PERMISSION_MODE": "prompt", "GJC_ACP_ABORT_SCOPE": "owned" }
```

### Troubleshooting

| Symptom | Cause | Fix |
| --- | --- | --- |
| `gjc` reads `error` in `paseo provider ls` | daemon still holds the pre-install config | `paseo daemon restart` |
| `gjc setup paseo --check` reports `stale` | config is correct, daemon has not reloaded | `paseo daemon restart` |
| `gjc setup paseo --check` reports `drift` | the entry was edited by hand or by another tool | reconcile manually, or `--remove` then re-install |
| `failed to create agent` in `$PASEO_HOME/daemon.log` (default `~/.paseo/daemon.log`) | `gjc` not resolvable from the daemon's PATH | re-run `gjc setup paseo` so the absolute path is rewritten |
| Permission-gated tools never prompt | `GJC_ACP_PERMISSION_MODE` overridden | set it back to `prompt` in the provider `env` |
| Nothing appears in Paseo after `gjc` | `paseo.autoImport` is off (the default) | `gjc config set paseo.autoImport true` |
| Announcement reports `daemon-auth-required` | the daemon requires a password | export `PASEO_PASSWORD`, or import manually |

Announcement details are recorded at debug level:

```sh
grep 'Paseo session announcement' ~/.gjc/logs/gjc.$(date +%F).log | tail -1
```

GJC reads no Paseo credential file; `paseo import` inherits the session environment.

Deeper reading: [ACP local development loop](./acp-local-development.md) ·
[External-control readiness](./external-control-readiness.md#paseo-custom-agent) ·
[Environment variables](./environment-variables.md#11-acp-permission-handling).

---

## Orca

[Orca](https://github.com/stablyai/orca) is a worktree ADE: it runs a fleet of agents side by side,
each in its own git worktree, with diff review, a mobile companion, and SSH/remote worktrees. Its agent
picker "just launches a process in a terminal", so **any** CLI agent works — including `gjc`.

GJC is not (yet) in Orca's preconfigured agent list. Custom agent registration — adding a new agent from **Settings → Agents** — is not yet supported upstream ([stablyai/orca#36718](https://github.com/stablyai/orca/issues/36718)); however, you can still use GJC in Orca today by overriding a built-in agent's command.

### Setup (workaround)

1. Install and authenticate GJC on the machine Orca runs agents on:

   ```sh
   curl -fsSL https://raw.githubusercontent.com/Yeachan-Heo/gajae-code/v0.15.3/scripts/install.sh -o gjc-install.sh
   sh gjc-install.sh
   gjc auth
   ```

   To pick a newer installer, change `v0.15.3` to the release tag you want (see [docs/install.md](install.md)).

2. In Orca, open **Settings → Agents** and select a built-in agent (e.g., "Claude"):

   - Click the override **Command** field
   - Replace the default command with `gjc`
   - Leave arguments empty
   - **Save**

   Orca will now launch `gjc` instead of that built-in agent when you create a worktree.

3. Create a worktree and pick the overridden agent in the agent combobox — GJC will start in the worktree terminal.

**Alternative:** If you prefer not to override a built-in agent, open a worktree terminal and run `gjc` directly (or in a nested tmux/zsh session for escape handling).

Orca pre-fills a permission-bypass flag for agents that expose one. **GJC has none by design** — leave
the argument list empty. GJC's own approval gates (`bash`, `eval`, destructive file operations, workflow
approvals) stay in force inside the worktree, which is the point: the worktree is disposable, the
approval record is not.

### Status and limitations

- **You get:** GJC in a worktree terminal with Orca's diff viewer, terminal splits, and mobile companion.
- **You do not get:** Deep integration features that require a built-in registry entry — usage / rate-limit tracking, account hot-swap, agent lifecycle hooks, and native status display. Those features need GJC in Orca's built-in agent catalog ([stablyai/orca#15025](https://github.com/stablyai/orca/pull/15025), still pending upstream).
- **Current limitation:** Custom agent registration ([stablyai/orca#36718](https://github.com/stablyai/orca/issues/36718)) is not yet supported, so the workaround above reuses an existing built-in agent's config entry with an overridden command. This will change once custom agents are supported.

### Driving several GJC worktrees at once

Orca's own CLI (`orca worktree create`, `snapshot`, …) composes with GJC's `--worktree` launcher and the
`gjc sdk session` CLI. If you want a controller — not a human — fanning work across GJC sessions, prefer
the [Coordinator MCP bridge](./hermes-mcp-bridge.md) over terminal scraping.

---

## T3 Code

[T3 Code](https://github.com/pingdotgg/t3code) is an agent-harness control surface with an excellent
mobile app: a local server on your machine plus iOS/Android/web/desktop clients that drive agent CLIs.

**Status: experimental.** Upstream T3 Code ships harnesses for Codex, Claude Code, Cursor CLI, Grok Build
and OpenCode only. There is no GJC harness in T3 Code today and no released bridge package, so nothing
here is a one-command install yet. Treat this section as the honest state of the art, not a supported path.

### What works today

Run T3 Code's server for the agents it does support, and drive GJC in parallel through its own machine
surfaces on the same box:

```sh
npx t3@latest              # T3 Code server + local web app
gjc sdk session list       # GJC's own session control surface, unrelated to T3
```

For phone access to GJC itself — questions, approvals, and prompts from a mobile device — GJC already
ships first-class remote surfaces that do not depend on T3 Code:

- [Telegram onboarding](./telegram-onboarding.md) — answer the agent from your phone
- [Discord onboarding](./discord-onboarding.md)
- [Bot / external controller integration](./bot-integration.md)
- [SDK & wire protocol](./sdk.md) · [SDK session CLI](./sdk-session-cli.md)

### What native support will look like

GJC exposes a conformance-tested ACP agent (`gjc acp`) with streaming session updates, spec-shaped
permission requests, and cancel semantics — the same surface Paseo consumes. A T3 Code provider only has
to map T3's thread/turn/permission model onto that surface. That work is proposed upstream in
[pingdotgg/t3code#7290](https://github.com/pingdotgg/t3code/discussions/7290) — a bespoke driver is a large change in T3 Code's Effect-TS provider
layer, so the discussion asks whether they want a `gjc` driver or a generic ACP driver first. Until
something lands there, `gjc` in T3 Code is not supported.

If you are building your own bridge, start from
[External-control readiness](./external-control-readiness.md) and
[ACP local development](./acp-local-development.md), and use `GJC_ACP_PERMISSION_MODE` to map permission
modes rather than inventing CLI flags — GJC has no permission-bypass flag.

---

## Herdr

[Herdr](https://herdr.dev) is a terminal multiplexer that knows which panes run coding agents and what
state each agent is in. It comes in two forms, and GJC integrates with both:

- the **Herdr TUI** (`herdr`), a tmux-style multiplexer that runs inside your terminal;
- the **Herdr desktop app**, whose terminals are run by **herdr-core** (`hc`).

There is nothing to install or configure on the GJC side. Start `gjc` in a Herdr pane or terminal and
GJC detects the host from the environment Herdr exports. It then reports its lifecycle so Herdr's
sidebar, attention notifications, and waits see GJC as an agent instead of a plain shell.

### What is reported

Both integrations derive the same states from the session lifecycle:

| State | When |
| --- | --- |
| `idle` | At startup, and whenever GJC waits at the input prompt with no background jobs running |
| `working` | While an agent turn is running, or after it ends while background jobs still run (`monitor` jobs do not count) |
| `blocked` | While the `ask` tool waits for your answer (nested `ask` calls stay `blocked` until the last one returns) |

On a normal exit GJC retracts the report, so the pane does not keep a stale state after it returns to
the shell. The retraction runs from GJC's process-exit handler, which a crash or a forced kill
(`SIGKILL`) skips: Herdr then keeps the last reported state — possibly `blocked` — until the next
report for that pane or an explicit release.

### Herdr TUI vs. Herdr desktop app

The two hosts use different protocols, and GJC picks the one matching the environment it was started
in:

| | Herdr TUI | Herdr desktop app (herdr-core) |
| --- | --- | --- |
| Detected by | `HERDR_ENV=1` plus a valid `HERDR_PANE_ID` | `HC_TERMINAL_ID` set and stdout is a TTY |
| How GJC reports | Runs the `herdr` CLI: `herdr pane report-agent <pane> --source custom:gjc --agent gjc --state <state>` | Writes an OSC 7501 status sequence to its own terminal: `ESC ] 7501 ; state=<state>[:kind=question]:app=gjc ESC \` (`:kind=question` is added only for `blocked`) |
| Session title | Also reported as pane metadata (`herdr pane report-metadata --title`), shown on the pane border | Not reported |
| Release on exit | `herdr pane release-agent` | `state=clear` |
| Reports from `gjc -p` / `--mode json` | Yes, if the run owns the pane | No — only interactive sessions report, so status bytes never mix into machine-readable stdout |
| Source | `packages/coding-agent/src/utils/herdr-pane.ts` | `packages/coding-agent/src/utils/herdr-core-status.ts` |

The desktop app integration requires GJC 0.19.3 or newer. The TUI integration shipped in 0.14.0.

All reporting stays on your machine: the TUI path talks to the local Herdr server over its socket
(`HERDR_SOCKET_PATH`) through the `herdr` CLI, and the desktop app path writes to GJC's own terminal.
Reporting is best-effort: a missing, slow, or failing Herdr CLI or OSC write never fails a turn, and
the `herdr` CLI runs detached with a timeout so it does not hold up a turn. One local step is
synchronous: before each TUI report GJC persists a small sequence watermark file, so slow or
contended local storage can briefly delay GJC.

### Starting GJC from Herdr's new-agent menu

Running `gjc` in any Herdr terminal is enough for status reporting. To also list GJC in the Herdr
desktop app's new-agent menu, add a program entry on the Herdr side. Herdr's own configuration format is
the authority here; at the time of writing, an entry in `~/.config/herdr-app/programs.json` looks like:

```json
{ "programs": {
    "gjc": { "name": "Gajae Code", "icon": "path/under/home/gjc.svg", "tint": true,
             "tile": "#1c1d21", "color": "#ffffff", "run": ["gjc"] } } }
```

`icon` is resolved relative to your home folder. Keep custom icons outside Herdr's shipped `icons/`
folder, which Herdr rewrites on start.

### Troubleshooting

- **GJC does not appear in the Herdr TUI sidebar.** GJC runs the `herdr` binary from `HERDR_BIN_PATH`,
  falling back to `herdr` on `PATH`; if neither resolves, nothing is reported. Check
  `echo $HERDR_ENV $HERDR_PANE_ID $HERDR_BIN_PATH` inside the pane.
- **GJC does not appear in the Herdr desktop app's Agents list.** Check that `HC_TERMINAL_ID` is set in
  that terminal, that you started GJC interactively (not `-p` or `--mode json`), and that `gjc --version`
  is 0.19.3 or newer.
- **A `gjc` started by another `gjc` does not report.** This is intentional on the TUI path. The session
  that claims a pane exports `GJC_HERDR_PANE_OWNER`, and any descendant `gjc` (an agent shelling out to
  `gjc`, a subagent, a scripted `gjc -p`) stays silent instead of taking the pane away from the session
  you are looking at.

---

## Tern

[Tern](https://github.com/stencil-hq/tern) is a terminal emulator with its own agent chat surface. GJC
works there two ways: as the shell command you run in a Tern tab, and as a custom stdio agent Tern
starts for a native chat.

### Register GJC as a custom agent

Tern's [custom agents][tern-agents] are commands that speak ACP over stdio. Open Settings › Agents ›
Custom agents and add GJC with command `gjc` and argument `acp`, so Tern speaks ACP to GJC over
stdin/stdout. Do not wrap it in a shell script that prints anything else on that stream.

| Field | Value |
| --- | --- |
| Command | `gjc` (an absolute path if Tern does not inherit your `PATH`) |
| Arguments | `acp` |

The [shell environment][tern-shell] guide covers how Tern builds the environment for the agents it
launches.

### Status reporting

Start `gjc` interactively in a Tern tab and GJC reports its lifecycle with the same OSC 7501
transport it uses for herdr-core, without needing `HC_TERMINAL_ID`: Tern sets `TERM_PROGRAM=tern` and
GJC writes `ESC ] 7501 ; state=<state>:app=gjc ESC \` to its own terminal.

| State | When |
| --- | --- |
| `working` | While an agent turn is running, again after you answer an `ask` prompt, and after a turn ends while background jobs still run (`monitor` jobs do not count) |
| `blocked` | While the `ask` tool waits for your answer |
| `done` | When a turn and its background jobs have ended and the result is ready for you |

Tern's `done` is deliberately not `idle`: Tern keeps a finished turn visible until you look at it, so
the state you see after completion is `done`, not the resting `idle` herdr-core uses. On exit GJC
retracts the report. Tern ignores tmux DCS passthrough, so GJC stays silent inside `tmux`, `screen`,
and `zellij` rather than emitting a sequence that would never reach the outer pane. Set
`GJC_OSC7501=0` to opt out. Protocol details are in Tern's [terminal status][tern-status] source.

### Verify a native chat

1. Register the agent as above and restart Tern so it reloads the settings.
2. Open a native chat with the GJC agent and send a prompt that runs a tool, for example
   `read package.json`.
3. Confirm the turn completes and the answer renders in the chat, then send a follow-up in the same
   chat to confirm the ACP session survives multiple turns.
4. Start an interactive run in a Tern tab and ask GJC to call the `ask` tool; Tern should show
   `blocked` while the question waits, `working` after you answer, and `done` when the turn finishes.

### Troubleshooting

- **No status in Tern's tab sidebar.** Check `echo $TERM_PROGRAM` inside the tab (it must be `tern`),
  that you are not inside `tmux`/`screen`/`zellij`, that the run is interactive (not `-p` or
  `--mode json`), and that `GJC_OSC7501` is not set to `0`.
- **The custom agent fails to start.** Run `gjc acp` by hand and confirm it stays attached to the
  terminal without printing startup text; fix the `command` path if Tern reports a spawn error.

[tern-agents]: https://github.com/stencil-hq/tern/blob/main/docs/src/guide/agents.md
[tern-shell]: https://github.com/stencil-hq/tern/blob/main/docs/src/guides/shell.md
[tern-status]: https://github.com/stencil-hq/tern/blob/main/lib/term/src/status.rs

---

## Choosing between them

- Want the deepest, best-supported integration with model/mode/thinking pickers and real permission
  prompts → **Paseo**.
- Want many GJC sessions racing in isolated worktrees with first-class diff review → **Orca**.
- Want to watch several agents' working/idle/blocked state side by side in one terminal workspace,
  with no setup → **Herdr**.
- Want a native chat and status lights inside your terminal emulator → **Tern** (register `gjc acp`).
- Want GJC on your phone right now → skip the host apps and use GJC's own
  [Telegram](./telegram-onboarding.md) or [bot](./bot-integration.md) surfaces.
