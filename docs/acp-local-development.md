# ACP local development

This page is for contributors to GJC's ACP code: how to run a source change through a real
client, how to check it, where the connection code lives, and how to extend or upgrade it.
The behavior that clients rely on is specified in
[External control readiness](./external-control-readiness.md#acp-connection-contract).

The commands assume macOS or Linux with a POSIX shell. The Paseo examples were verified with
Paseo 0.2.5; confirm command and status names when using a newer release.

## The loop

```sh
bun run build:native        # only when crates/ changed
bun run install:dev:bin     # compile dist/gjc and point `gjc` on PATH at it
bun run restart:sdk-broker -- --close-session-hosts  # REQUIRED — see below
```

Then drive it from a client, or from a bare stdio handshake:

```sh
printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,"clientCapabilities":{"fs":{"readTextFile":true,"writeTextFile":true},"terminal":true}}}' | gjc acp
```

## Restarting the broker

`gjc acp` is a thin stdio front end. It attaches to the SDK broker of the agent directory, and
the broker runs the agent loop in one `sdk session-host-internal` child per session. The broker
is long-lived and starts hosts from the entrypoint it was itself started from. **A rebuilt
binary therefore reaches ACP sessions only after the broker is replaced.** Until then your
change appears to have no effect, which looks exactly like a broken fix.

`bun run restart:sdk-broker` asks the published broker to shut down over its authenticated
loopback channel, waits for that broker identity to disappear, and starts a replacement from
this checkout. A broker that predates the `broker.shutdown` operation answers
`unknown_operation`; the restart then sends `SIGTERM`, and only while the published pid still
carries the published process incarnation.

| Option | Effect |
| --- | --- |
| `--close-session-hosts` | First closes every broker-spawned host in the agent directory. This can interrupt active ACP work. Interactive `gjc` TUI sessions stay open. |
| `--agent-dir <path>` | Restarts the broker of another agent directory. |

Without `--close-session-hosts`, running hosts keep executing the old source, and clients keep
reattaching to them. A broker-only restart is enough only when you then create a fresh ACP
session.

### Confirming what is live

| Question | Command |
|---|---|
| Which binary is `gjc`? | `readlink $(which gjc)` |
| When was it built? | `ls -l packages/coding-agent/dist/gjc` |
| Which broker is serving? | `ps -eo pid,etime,command \| grep '[b]roker-internal'` |
| Which hosts are running? | `ps -eo pid,etime,command \| grep 'session-host-internal'` |

`bun run install:dev:bin` prints the symlink it wrote and runs a smoke test, so its output
already answers the first question.

Check the broker before drawing conclusions about a change. A stale one shows the path of a
different checkout, or an elapsed time that predates your build:

```
19466  08:25:00  /Users/you/git/gajae-code/packages/coding-agent/dist/gjc sdk broker-internal --agent-dir /Users/you/.gjc/agent
```

After the restart, the broker runs your checkout's source:

```
79955  00:09  bun --config=.../src/sdk/broker/internal-source.bunfig.toml .../src/cli.ts sdk broker-internal --agent-dir /Users/you/.gjc/agent
```

### Using a scratch agent directory

For an isolated client or a CI run, set `GJC_CODING_AGENT_DIR` to a fresh directory. The client
then owns a broker started from the same build.

```sh
bun run restart:sdk-broker -- --agent-dir /tmp/gjc-acp-agent --close-session-hosts
GJC_CODING_AGENT_DIR=/tmp/gjc-acp-agent gjc acp
```

A fresh agent directory has no credentials. Authenticate inside it, or use provider environment
variables or an auth broker. Stored credentials live in `agent.db`, not `models.db`. Copying a live
SQLite database is unsafe: copy `agent.db` only while no process is using the original or the copy.

For Paseo, put `GJC_CODING_AGENT_DIR` in the provider's `env` entry and restart the Paseo daemon,
or pass it with `paseo run --env`.

### Startup-control provenance errors

Attaching to a session reads the host capability `primaryControlSurface`, which landed after
v0.16.7 in `be4c88383` (#5411). Two failures surface here, with different fixes:

- `is served by a live GJC host that predates startup control provenance`: the broker or session
  host is older than the ACP front end. The client is fine, and upgrading it leaves the running
  host as it is. Restart the broker with `--close-session-hosts`; the current build then resumes
  the session from its stored record. A v0.16.7 host can report `promptTerminalOutcomeVersion: 1`
  while omitting `primaryControlSurface`, and is rejected for that reason.
- `did not answer runtime.capabilities`: the host never answered the query, so its build age is
  unknown. Treat it as a transport or startup problem first. The reported reason is a bounded safe
  category; unrecognized failures read `query failed`, without the raw host error text.

A missing field is always an error, even when the other is present. A default would give ACP the
permission and lifecycle authority that #5411 withholds from a host of unknown origin.

## Driving it from Paseo

[Register GJC in Paseo](./external-control-readiness.md#paseo-custom-agent), then:

```sh
paseo daemon restart              # after editing config.json
paseo provider ls                 # gjc must read `available`, not `error`
paseo run --provider gjc --cwd /tmp/gjc-acp-test --wait-timeout 3m "your prompt"
paseo logs <agent-id>             # rendered transcript
paseo ls                          # lifecycle: running / idle / error
paseo stop <agent-id>             # exercises session/cancel
paseo delete <agent-id>
```

The Paseo daemon is a separate long-lived process. Restart it after a config change. After a GJC
rebuild it can keep running, because it spawns `gjc` per session.

`--wait-timeout 3m` ends only the CLI's wait; the agent may remain `running`. GJC has its own limit,
`sdk.promptDeadlineMs`, which defaults to 60 minutes and settles as `prompt_deadline_exceeded`.

When the CLI prints something opaque like `Failed to create agent: [object Object]`, read the
JSON-RPC error in the daemon log:

```sh
grep -i 'failed to create agent' ~/.paseo/daemon.log | tail -1
```

## Connection code

The agent side serves editors through `gjc acp`. The client side drives the Devin and Antigravity
CLIs. Both are built on the
[ACP SDK](./external-control-readiness.md#sdk-and-acp-sdk), `@agentclientprotocol/sdk`.

| File | Responsibility |
| --- | --- |
| `packages/coding-agent/src/modes/acp/acp-connection.ts` | Registers each protocol method by name, lists the extension requests in `ACP_EXTENSION_METHODS`, and defines `AcpClientPeer`, GJC's own interface for calls to the client. |
| `packages/coding-agent/src/modes/acp/acp-mode.ts` | Owns the stdio transport and `ACP_MAX_MESSAGE_BYTES`, derived from the limits in `packages/coding-agent/src/utils/image-limits.ts`. |
| `packages/coding-agent/src/modes/acp/acp-session-defaults.ts` | Fills in empty MCP server lists that a client left out, before the library validates the request. |
| `packages/coding-agent/src/modes/acp/acp-agent.ts` | Implements the handlers on top of GJC's SDK. `acpRequestFailure` maps GJC errors to JSON-RPC errors. |
| `packages/ai/src/providers/acp-transport.ts` | The shared client-side connection for `devin-acp.ts` and `antigravity-acp.ts`. Its message cap is `ACP_CHILD_MAX_MESSAGE_BYTES`, 512 MiB. |

### Adding a method

For a protocol method:

1. Add the handler to `AcpAgentHandlers` and register it in `connectAcpAgent`, both in
   `acp-connection.ts`. An unregistered method gets `-32601`.
2. Implement it in `AcpAgent`. Throw `AcpSdkAdapterError` with a specific code, so that
   `acpRequestFailure` can map it.
3. If the method has a capability, advertise it in `initialize`.

For a GJC extension request, add its name to `ACP_EXTENSION_METHODS` and handle it in
`AcpAgent.extMethod`. `_gjc/sdk/*` handlers validate their own params and report failures as
`{ ok: false, error }`; `session/set_model` is a standard ACP request whose failures reject and
reach the client as JSON-RPC errors. Cover it in `packages/coding-agent/test/acp-extension-methods.test.ts`.

In both cases, update the
[connection contract](./external-control-readiness.md#acp-connection-contract).

### Upgrading the ACP SDK

1. Change the pin in the `catalog` of the root `package.json`. Both packages refer to it as
   `catalog:`.
2. Run `bun install`. `minimumReleaseAge` in `bunfig.toml` refuses a version published in the last
   3 days; wait until the version is old enough.
3. Import types, apps, and constants from `@agentclientprotocol/sdk/unstable` everywhere.
   `session/fork`, `configOptions` on session responses, and prompt `usage` are outside the
   library's stable entry. A minor release may change what that entry exports, so follow this
   checklist for minor updates too, including the ones Dependabot proposes.
4. Read the [library's release notes](https://github.com/agentclientprotocol/typescript-sdk/releases)
   for changes to message validation, batches, the `initialize` gate,
   and size limits: the library implements those parts of the contract. Its default message cap is
   32 MiB, so both sides must keep passing their own. Also compare the comments on
   `AgentRequestHandlersByMethod` in its type declarations: they state what a handler must do with
   new fields, such as refusing an unknown `cursorId`, which the type check cannot catch.
5. Run `bun run check:ts` and the checks in [Automated checks](#automated-checks).

## Checking a change

### Automated checks

| Command | Covers |
| --- | --- |
| `bun test packages/coding-agent/test/acp-*.test.ts` | Connection, capabilities, prompts, sessions |
| `bun test packages/coding-agent/test/acp/` | Cancellation, replay, typed failures, startup provenance |
| `bun test packages/coding-agent/test/sdk-acp-*.test.ts` | The path from ACP through GJC's SDK |
| `bun test packages/ai/test/devin-acp-provider.test.ts packages/ai/test/antigravity-acp-provider.test.ts` | The client side |
| `bun run conformance:run` (arguments below) | The pinned `acp-core-v1` corpus; see [release gates](./external-control-readiness.md#acp-conformance-and-air-release-gates) |

The conformance run needs an agent command, a report path, and a seeded workspace:

```sh
scratch="$(cd "$(mktemp -d)" && pwd -P)"
printf 'acpx conformance workspace\n' > "$scratch/README.md"
bun run conformance:run -- \
  --agent-command "bun packages/coding-agent/scripts/acp-conformance-agent.ts" \
  --format json --report "$scratch-report.json" --cwd "$scratch"
```

- `--cwd` must be a real path. The ACP client checks its session root against the resolved path, so
  the wrapper rejects a path reached through a symlink, such as `/tmp` on macOS (`/private/tmp`).
- The agent command runs under a temporary HOME that is removed afterwards, so your `~/.gjc` stays
  untouched. Set `GJC_ACP_CONFORMANCE_HOME` to run it under a HOME you choose.
- The first run downloads the pinned corpus.

### Manual smoke test

Unit tests cover the individual terminal and cancellation contracts. The complete lifecycle of
client, daemon, and processes needs a manual run. At minimum:

- **`initialize`** through the bare stdio handshake above, to read the advertised capabilities.
- **A configured continuation path.** Exercise a deterministic todo reminder, TTSR resume, or
  auto-continue setup and verify that the same `session/prompt` settles instead of remaining
  `running`. Settlement is the invariant. The number of `agent_start` events varies, because a
  continuation may start another agent run or continue within a managed loop.
- **A follow-up turn on the same session**, including a tool call that touches the filesystem.
- **Cancel mid-turn.** The pending prompt must settle as `cancelled`, and the agent must land on
  `idle` without a transport error.
- **A changed session option**, such as another model or thinking level, if the client offers them.
