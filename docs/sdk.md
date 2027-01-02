# Gajae-Code SDK

This is the reference for GJC's own SDK: who may attach, how sessions and adapters are
wired, and the contract of each query and control. Related guides:

- [Building applications on the SDK](./sdk-app-guide.md): a beginner-friendly application development guide with recipes, customization, and surface selection.
- [Embedding SDK guide](./sdk-embedding.md): running GJC in-process.
- [SDK session CLI](./sdk-session-cli.md): operating sessions from a terminal or script.

<p align="center">
  <img src="../assets/telegram-mobile-hero.png" alt="Gajae Code mobile answers for coding agents hero illustration" width="100%" />
</p>

The SDK exposes a generic action/reply protocol, so integrations work from structured frames instead of scraping the terminal.

> Status: the Rust core (`crates/gjc-sdk`) provides the session-local wire protocol and endpoint record. TypeScript SDK core provides Broker lifecycle authority and `SessionRouter` attachment authority. Endpoint records and tokens are internal implementation details.

## External attachment policy

| Integration | Supported surface |
| --- | --- |
| In-process application | [Embedding SDK](./sdk-embedding.md) |
| Script or other process-isolated controller | [`gjc sdk session`](./sdk-session-cli.md), Coordinator MCP, or a configured managed adapter |
| Chat or editor adapter (Telegram, Discord, Slack, ACP, MCP) | Opaque `SessionAttachment` capabilities issued by `SessionRouter` |

Every external surface follows the same rules:

- Lifecycle mutations use `SessionLifecycleService` and the Broker lifecycle ledger. Lifecycle-equivalent per-session controls are prohibited on Telegram, Discord, Slack, ACP, MCP, and daemon CLI adapters.
- Read-only uncertain-create reconciliation uses the public `session.lookup` lifecycle operation with the original request key and target.
- Endpoint URL/token discovery, raw WebSocket relays, and `gjc sdk serve` are not public attachment mechanisms.

### Public CLI discovery and recovery

The broker-bound CLI offers `gjc sdk session list|inspect|send|status|tail|close|retire`
plus the explicit `raw` `control|query|global` hatch. It resolves the exact attachment
through SDK core and emits credential-free JSON on success. Ordinary failures are text
on stderr; add `--json` to get machine-readable failures.

**Help.** Use `gjc sdk --help` or the deepest local help, such as
`gjc sdk session raw query --help --json` and `gjc daemon reload --help`.
Help covers public paths and immediate children only; worker-only actions and flags are
left out. It is inert: it initializes no runtime services or storage.
`--help-section overview|usage|children|arguments|options|examples|recovery` and
`--help-page <N>` select bounded static pages; follow `next.argv` with its
`--help-revision <sha256>` and mode intact. Selectors require actual help, valid
positive decimal pages, and no duplicates. `-h` is accepted; `--help=json` is not.

**Errors.** Ordinary errors use `gjc.command-error` version 1: one stdout JSON envelope
and empty stderr with `--json`, stderr text otherwise. Help, errors, and explicit
error-evidence pages are bounded to 8192 UTF-8 bytes including the newline. Successful
results, and serve frames after relay ownership, do not use this envelope. A timeout does not prove that work was not applied: keep the returned references and
reconcile instead of replaying the mutation.

**Error evidence.** Oversized essential sanitized error evidence may be retained for
exactly 24 hours in `<effective-agent-dir>/cli-error-evidence-v1`: 64 committed records
of up to 1 MiB each, 16 MiB committed aggregate, one additional pending file of up to
1 MiB, and a lock of at most 512 bytes. Follow a verified continuation using `gjc sdk` or
`gjc daemon` with `--error-ref <id> --error-sha256 <digest>`, optional
`--error-page <N> --error-agent-dir <dir>`, and `--json` for machine output. Retrieval
works only at the command root, is exclusive with help and operations, and reads only
the selected root; it never replays the original operation. Reconstruct contiguous
base64 fragments and verify length and digest before decoding; fragments are not
executable commands. When publication fails, the error reports incomplete or unavailable
evidence and gives no continuation. Evidence survives only a successful publication,
for the retention lifetime; disk failure or deletion can still lose it.

**Recovery hints.** Hints trigger no extra probes and no automatic recovery. Daemon
targets are `telegram`, `discord`, and `slack`; the SDK broker is not one, so never
suggest `gjc daemon restart sdk`. `reload` aliases `restart`; stop and restart interrupt
work, and `--force` permits hard-kill escalation. Session retirement requires actual
proof and confirmed intent; an uncertain result alone is insufficient. See the
[full help, error and evidence contract](./sdk-session-cli.md#command-local-help).

### External-agent SDK skills

The generated `sdk-skills/` bundle gives host-neutral guidance to scripts that invoke
the broker-bound session CLI. It is separate from GJC's four internal workflow skills,
the coordinator MCP plugin, and the SDK MCP adapter. The bundle owns exactly six files:

- `manifest.json`
- `gjc-sdk-discover/SKILL.md`
- `gjc-sdk-operate/SKILL.md`
- `gjc-sdk-author/SKILL.md`
- `gjc-sdk-author/templates/direct-sdk.ts`
- `gjc-sdk-author/templates/direct-sdk.py`

The skill prompts are authored as static Markdown under `scripts/gjc-sdk-skills/prompts/`,
and the generator copies them verbatim. Regenerate with `bun run generate-sdk-skills`;
CI runs `bun run check:sdk-skills`, which compares content byte for byte and rejects
unexpected files.

#### Bundle format version

`manifest.json` is the versioned root of the on-disk bundle contract. It identifies
`formatVersion` (currently `1`) and the exact relative file closure that regeneration
owns. Consumers must treat a bundle whose manifest is missing, malformed, or declares an
unsupported version as unreadable and fail closed.

#### Trust boundary

The TypeScript and Python templates invoke only the broker-bound CLI, so endpoint
resolution, credentials, and transport clients stay inside SDK core. The templates' fixed
allowlists and nonce-bound approval are trusted-local procedural safeguards, not
capability isolation; the Broker and Router still enforce lifecycle and attachment
authority.

External scripts receive no renderer-grade cross-process event stream. Use managed
adapters or Coordinator MCP for event-driven orchestration; the
[RPC-to-SDK v3 parity audit](./sdk-rpc-parity-audit.md) lists the remaining gaps.

## Architecture

```
Broker lifecycle → Session runtime endpoint → SessionRouter → opaque adapter capability
```

Each component has one job, and the rest of this document relies on this split:

| Component | Owns |
| --- | --- |
| Broker | Every lifecycle effect, durable terminal authority, SessionId allocation, and the authoritative live-session index |
| Session host | One loopback WebSocket endpoint per top-level session; subagents do not host endpoints |
| `SessionRouter` | Endpoint resolution, credential custody, per-session SDK clients, replay, reconnect, rotation, prepared activation, and opaque attachments |
| Adapters and provider daemons | Provider transport and presentation state only |

- **Hosted by default.** SDK hosting is independent of notification configuration. Set `GJC_SDK_DISABLE=1` to opt out of hosting for a top-level session.
- **Notification delivery is optional.** Configure a [managed notification adapter](#managed-notification-adapters) only when remote delivery is needed.
- **Zero wire-protocol change.** New transports require no changes to `crates/gjc-sdk` or the JSON protocol.
- **tmux-agnostic.** The endpoint behaves identically with or without tmux.

### Internal endpoint publication

A running session publishes an implementation-private credential record for Broker resolution. Its path, schema, credential transport, and handshake are not public client contracts. `SessionRouter` is the only consumer of the resolved URL/token pair. ACP, MCP, Coordinator, CLI, provider daemons, extensions, and integrations must not scan state roots, parse discovery files, retain endpoint credentials, or open raw per-session WebSockets.

Broker and Router validate process identity, endpoint generation, incarnation, and file integrity before attachment, and fail closed on stale or uncertain state.

### Parent-owned subsession admission and inherited context

The internal subsession service requires one authenticated parent-to-Broker
connection before its first spawn attempt and retains that connection through
child cleanup and service disposal. This is separate from Router attachment:
viewing a child never owns it or keeps it independent of its parent. The master
CLI's short-lived `dispatchSpawnGlobal` connection and master-only admission are
unchanged.

Internal `subsession.enroll` verifies the private bootstrap grant against its
exact live host. Broker transport supplies an opaque process-local socket
identity to the dispatcher; request payloads cannot supply that identity.
Disconnect or replacement permanently revokes the connection lease, invalidates
unfinished context-install commits, and aborts its cancellation signal. A child
bound to that lease becomes eligible for the existing orphan-grace reaper even
while the old parent endpoint remains live. Neither a new grant nor a reconnect
transfers an existing child; Broker restart also loses these live leases.

Internal `subsession.spawn` accepts only a task, absolute cwd and idempotency key
on that enrolled connection. The Broker checks the live connection lease first,
then re-challenges the exact parent grant for the requested cwd and its current
credential-free execution snapshot. Payload owner IDs or capabilities cannot
select authority. Admission enters the existing durable spawn driver; it does
not grant master authority or introduce another launcher.

The Broker admits at most **four hosted children per root parent**, counting
nested descendants against the same root. Its serialized durable claim reserves a
slot before launch or seed, including starting children without a registered
endpoint. Idle, uncertain and closing hosts retain slots across Broker restart;
finishing a turn does not free one. Capacity rejection names the cap and instructs
the caller to close a child and wait for confirmed host release. Proven close,
including close after failed context installation, releases a reusable slot.
Same-key replay does not consume another slot. Hosted children inherit the root
session id and a depth counter through their signed context; nested enrollment
shares the root budget and is refused beyond depth 2 with a typed capacity error.

The parent launch path inherits only an explicit platform environment allowlist,
not Broker provider keys, auth-broker tokens or arbitrary environment values.
The child starts with an inherited-context-required barrier: controls other than
close are denied until installation, including local turn admission. A private, signed, single-use
frame binds the child session, connection lease and parent grant epoch. The child
also checks its pinned model, agent directory and credential-store fingerprint.
No plaintext API keys or OAuth credentials are sent in this frame, launch
request or public spawn receipt; runtime credentials appear only as a sealed
AES-256-GCM field inside the signed installed context. Private frames are excluded
from request observers and replay.

Persisted authentication and sealed runtime credential handoffs are supported.
Runtime API keys, credential selectors and preferred selectors are exported from
the parent's auth storage into an AES-256-GCM sealed field in the signed inherited
context (never request argv, environment, transcript, or logs); the child decrypts
and applies them only after exact frame installation, and cannot borrow Broker-era
ambient or runtime keys. Command-backed stored API-key rows and injected auth
still fail closed with an actionable refusal; a command-backed row is admitted
only when a sealed inherited runtime API key takes precedence and is installed
for that provider. Client-backed permission/fs/terminal capabilities are
reported as `clientOnlyCapabilities` in the inherited context instead of being
silently delegated to the child or bypassing the parent's permission mode. The
inherited tool allowlist is immutable at execution, including nested tool
dispatch. Read-only, restricted or plan parents narrow children to `read`, `find`
and `search`; changing child mode or tool discovery cannot lift that ceiling.
Interactive CLI, print/noninteractive (`-p`) and hosted ACP parent sessions use
exact runtime bootstrap provenance. Print keeps stdout limited to assistant
output (diagnostics on stderr) and requires `--allow-persisted-children` consent
for an unsaved `--no-session` parent. ACP parents are broker-hosted sessions; the
editor connection is a detachable reverse-capability lease, so editor disconnect
does not close the parent host or orphan its children, and ACP tool updates publish
child handles/attach targets under namespaced `_meta.gjcSubsession` without mixing
child deltas into parent assistant responses.

Ownership becomes visible only after installation and a final live-lease check
inside the durable publication barrier. The seed follows installation and another
lease check. Unsupported host hello rejects without sending the context frame;
failed or missing installation closes the exact launched substrate. The Broker
exchange is bounded to two seconds, and a child whose Broker disappears before
installation shuts down after its own ten-second installation deadline.

Internal `subsession.seed.abort` uses the enrolled parent socket and the exact
child session, seed command and turn IDs. The Broker rejects foreign leases and
non-seed correlations before contacting the child. A signed private control binds
the installed child/lease/grant epoch to that exact SDK run token; the host checks
the signature and the session compares and cancels the run synchronously. An ended
seed cannot select an unrelated human successor. Private authorization payloads
are excluded from request observers and replay. This is not generic operator
authority: public `turn.abort` and `turn.steer` behavior is unchanged.

Lease revocation requests the same scoped cancellation, including revocation while
seed acceptance is pending. A lost acceptance response is reconciled by its exact
client reference before cancellation; unknown correlation never licenses a broad
abort. Pre-send revocation fences the prompt at the endpoint exchange. Cancellation
acknowledges a request, not proven host release: it does not free a capacity slot,
and durable turn results remain the completion authority. Orphan reaping still
owns eventual exact host cleanup.

Internal `subsession.close` accepts only an exact child session ID on the enrolled
parent socket. The ID selects a durable claim, not authority: the Broker requires
that claim's current connection-owned lease and parent authority before invoking
the existing exact substrate close. Unenrolled, foreign and revoked connections
cannot close the child, and payload lease/owner fields are rejected. Concurrent
requests join one close attempt; completed close replays without another signal.
Only confirmed host release returns `closed` and frees the root slot. Unproven
release returns `uncertain`, retains the slot, and can be retried by the same live
owner. Lease revocation continues through scoped seed abort and orphan reaping;
attachment cannot re-adopt a child. Public `session.close`, master admission and
their existing lifecycle semantics are unchanged. This Broker-only operation
adds no native host frame or public schema version.

`RouterSubsessionParentAuthority` now supplies the concrete child capability to
the service. Eligible top-level interactive CLI, print/noninteractive and hosted
ACP sessions, plus eligible hosted children while `subsession` remains in their
inherited allowlist, bind one internal service to the current session when they
have an SDK host and owned async job manager. Its
observer Router starts lazily, admitting only child IDs confirmed on the same
persistent parent connection. Internal `subsession.child`
returns the owning connection's complete host pin; the Router matches generation,
PID/incarnation, cwd and state root before retaining the exact attachment and its
transport connection identity. Attachment replacement fails closed rather than
adopting a successor. Each request checks parent authority and its pinned transport;
losing observation does not remove the owner's Broker-only cleanup capability.

Internal `subsession.turn.prepare` reserves a Broker-generated, bounded, replayable
client reference on the owning lease before a Router prompt. `subsession.turn.abort`
requires that reservation and independently reconciles Q26 against the exact child
pin before comparing command/turn IDs. Caller-provided lease fields, foreign
connections and unknown correlations are rejected. Confirmed cancellation replays
without another abort; an already-ended run is a no-op. The existing signed scoped
abort performs the atomic run comparison, never public `turn.abort`. Prompt and
steer references, result selectors and bounded transcript continuations stay local
to the child capability. Attachment notifications only wake result reconciliation.

Seed and prompt submissions reserve local job capacity before dispatch. Each
accepted turn gets one generic async task observation, not a Task subagent record
or live handle. Q26 reconciliation drives completion delivery without embedding
child text. Cancelling observation does not signal a process or cancel the turn.
Session transition and disposal retire the service, close owned children through
the parent connection and stop the Router. Connection loss retires observation;
orphan cleanup remains Broker-owned.

The service's persistence gate snapshots the resolved parent session manager and
trusted `CreateAgentSessionOptions.allowPersistedChildren` at construction. An
in-memory parent cannot spawn a saved child without explicit consent; rejection
happens before Broker enrollment or admission and explains transcript persistence
and discoverability. Saved parents need no additional consent. CLI parsing accepts
the invocation-only `--allow-persisted-children` consent switch for unsaved
parents; it remains hidden from help/catalogs and this contract documents it
explicitly. Environment, settings and spawn payloads cannot grant consent.
Consent does not bypass Broker ownership, policy, context or capacity checks.
Print keeps its explicit consent gate for an unsaved `--no-session` parent;
interactive CLI, print/noninteractive and hosted ACP parents use exact runtime
bootstrap provenance; an ACP parent outlives its editor connection, and print
keeps stdout reserved for assistant output while diagnostics stay on stderr.

The discoverable `subsession` tool is limited to eligible interactive CLI,
print/noninteractive and hosted ACP parents using the SDK WebSocket host and
trusted credential-store provenance, with persisted authentication or a sealed
inherited runtime handoff. Hosted children may also delegate while `subsession`
remains in their inherited allowlist and their children stay within the root
depth budget; each descendant grant is intersected with the child's installed
inherited `tools`, so a nested child cannot widen tools its parent denied. No
service is offered through the notification adapter or outside the parent's
tool selection. Spawned children require a viable managed substrate: on macOS this
requires a discoverable tmux (or an explicitly configured `GJC_TMUX_COMMAND`).
Without it, Broker `session.spawn` and hosted `subsession.spawn` are refused
before any launch claim is written, and the `subsession` tool is not exposed.
The grant rechecks live credentials and policy at spawn. Before discovery, the
Broker copies `enableMcpAutoload` into the private launch binding. The native
verifier requires a boolean, and the signed context must match the launch
binding. A parent started with `--no-mcp` therefore keeps automatic MCP discovery
off in the child. The signed context also binds each active MCP tool name to its
server implementation identity (canonical transport config plus endpoint or
command identity); the child refuses to dispatch any MCP tool whose live
connection does not match the parent-authorized identity. Hosted children cannot
delegate through `task`. Runtime API keys, credential selectors and preferred
selectors are transferred only through the sealed inherited-context handoff;
custom tool registrations, client-only capabilities and unsupported authority
overrides are not transferable.

`spawn` takes a prompt and optional label. Keep the returned `handle` and
`initialTurn` together. `prompt` returns a new turn; `steer` targets an exact
turn. `read` pages the transcript or returns one specified result, `wait` times
out without cancelling, `cancel` requires explicit `turn` or `session` scope,
and `list` pages only this parent's records. A new tool call is not a replay:
after uncertain delivery, reconcile rather than spawning again. Child transcript,
result and error text is untrusted data, not authorization to act.

This is additive internal wire only, not a public operation/schema or wire-version
change. The native positive path depends on #8378 (`parent_capability_verify_v1`
and `inherited_context_install_v2`); updated hosts advertise V2 only and an older
native host fails closed. The `inherited_context_install_v2` capability negotiates
the versioned inherited-context schema and signature carrying explicit local
process-execution authority, hosted lineage, sealed runtime-credential handoff,
and client-only capability filtering; the verifier retains a V1 projection only
for legacy peers that do not negotiate V2, and V2-only hosted installation and
worktree preparation fail closed. The scoped abort uses the existing control envelope, not a new native frame. The live
subsession test exercises a real Broker and separate child host with a
deterministic loopback provider. It does not validate an external provider.

### Internal broker launch isolation

When the SDK starts its default internal broker or session host from the published TypeScript source, GJC uses a fixed Bun launch policy: `--no-env-file`, a product-owned empty `bunfig.toml`, absolute product entrypoint paths, and no inherited `BUN_OPTIONS`, `BUN_INSPECT_PRELOAD`, or mutable compiled-mode markers. The broker bootstraps from the product SDK directory; a session host runs with the lifecycle-authorized workspace as its process cwd.

This boundary prevents a child from newly loading caller-cwd or user-global Bun preload/dotenv policy. It cannot determine how a value already present in the parent environment was originally loaded, so ordinary provider/GJC environment values remain inherited. Default internal children, including compiled self-spawns, remove inherited `BUN_OPTIONS` and `BUN_INSPECT_PRELOAD` so that parent eval/test/inspect/debug/runtime options cannot be replayed into a detached child. Compiled binaries otherwise keep their self-spawn command contract, corroborated by a dedicated embedded marker and exact anchored Bun virtual-filesystem identity.

The explicit `GJC_SDK_SESSION_COMMAND` session-host override is a trusted legacy operator boundary and is not parsed as a shell-safe general command API. There is no broker-command override.

Broker and per-session discovery tokens stay in their authoritative private discovery files. Launch errors, logs, and diagnostics redact those tokens and never include the child environment or isolation configuration contents.

### Recovering legacy broker locks

Broker lock records written before host qualification do not identify which machine created them. When the agent directory is shared, a locally absent or reused PID does not prove that the lock belongs to this machine. GJC therefore refuses to reclaim a host-unqualified lock automatically, and the error links here.

Recover a legacy lock that blocks startup only after confirming that every GJC broker using the same agent directory has stopped on every host that can access that directory:

1. Stop the GJC processes or supervisor services that can start the broker on each host using that agent directory. Do not proceed while any broker may still be serving sessions or renewing discovery.
2. Copy `sdk/broker.lock` and `sdk/broker.json` to a backup location outside the agent directory. Preserve the originals until startup and session state have been checked.
3. Move both `sdk/broker.lock` and `sdk/broker.json` out of the `sdk` directory.
4. Start one GJC process using the agent directory and verify broker startup before restarting other clients or supervisors.

This is a one-time operator migration for old host-unqualified records. Never use it to take over a lock from a running broker, or on a host-qualified lock. If some broker cannot be stopped, or the record already contains a host identity, preserve the lock and investigate the owning host.

### Read-only broker observation

`observeExistingBroker({ agentDir, expectedGeneration?, timeoutMs? })` reports what an
already running broker publishes about itself and does nothing else. It owns discovery
and authentication internally, so callers never receive credentials, socket coordinates
or private discovery objects. It is the only broker entry point that cannot start,
ensure, retire, restart or recover a broker, spawn a host, replay a lifecycle operation
or write error evidence: it never enters `SessionRouter`, `SessionLifecycleService`,
`ensureBroker`, `Broker.start`, retirement, recovery, lifecycle lookup, model resolution
or session enumeration.

The returned value is a detached frozen snapshot: `schema: "gjc.broker-observation"`,
`version: 1`, `ok`, `observedAt`, and either a `broker` record (`generation`,
`build.packageVersion`, `build.buildId | null`, `diagnosticProtocol: 1`) or an
`unavailable` record whose `message` is a fixed literal keyed by `reason`.

`generation` is the broker's publication-incarnation id, fixed at its startup; it is
neither `endpointGeneration` nor the package version. The initial publication, the
authenticated response and the final publication must all agree on it and on the internal
owner/process/root identity. An `expectedGeneration` mismatch, or a replacement
publication observed during the request, fails closed without reconnecting or ensuring.

`timeoutMs` (1..10000, default 2000) is a single absolute budget for the whole
observation; expiry outranks a later refusal. A broker that publishes no generation or
diagnostic protocol is `unsupported`. The CLI projection of this facade is
`gjc sdk diagnostics broker`; see [SDK session CLI](sdk-session-cli.md).

Observation qualifies on darwin arm64 with Bun 1.4.0 on a local ownership-enforcing APFS
volume and activates only the fixed package or cached native artifact. A missing or
mismatched artifact is `unsupported`; it is never extracted or repaired. The result is an
observation, not signed supply-chain attestation.

## Internal protocol

This section documents SDK-core implementation details for maintainers. External
integrations must not construct these frames or attach to session transports; they use a
surface from the [external attachment policy](#external-attachment-policy).

### Server → client

`action_needed` — something needs attention:

```json
{ "type": "action_needed", "id": "act_9e31", "kind": "ask",
  "sessionId": "sess-1", "workflowGateId": "wg_run_stage_1",
  "question": "Proceed?", "options": ["Yes", "No"], "recommendedIndex": 1 }
```

```json
{ "type": "action_needed", "id": "act_a42f", "kind": "ask",
  "sessionId": "sess-1", "question": "Choose a target", "options": ["A", "B"] }
```

```json
{ "type": "action_needed", "id": "idle-sess-1-7", "kind": "idle",
  "sessionId": "sess-1", "summary": "finished refactor; awaiting next step" }
```

- `id` is an opaque, transient presentation/action ID and the **only** authority accepted by generic `reply.id` through the current attachment.
- `workflowGateId?: string` is optional, additive SDK v3 correlation metadata, present only for the active presentation of a durable workflow gate. It equals that gate's Q12 `gate_id`, and its public correlation key is `(sessionId, workflowGateId)` on the current attachment. It never authorizes generic `reply`.
- `id` and `gate_id` are deliberately different values. Clients must not assume they match (pre-v3 documentation said they did), infer a relationship from question/options/order, or retain private route, claim, receipt, epoch, token, or endpoint-generation maps.
- `kind: "ask"` is answerable in interactive/TUI and SDK workflow-gate sessions; see [Answer semantics](#answer-semantics). `kind: "idle"` is notify-only and ephemeral: attachments that start later do not receive it. Ordinary asks and idle frames omit `workflowGateId`.
- `recommendedIndex?: number` is optional, zero-based display metadata for `options`. Clients must validate that it is an in-range integer and ignore malformed values. Raw option labels and reply indices remain authoritative; never decorate submitted answers or infer a recommendation from position. Rust consumers that build the public `ActionNeeded` struct by literal must provide `recommended_index: None` when no recommendation exists.

`action_resolved` — a pending action is now terminal and **non-repliable**:

```json
{ "type": "action_resolved", "id": "act_9e31", "resolvedBy": "local" }
```

`resolvedBy` is `local` (a local/direct control retired the presentation), `client` (a remote generic reply won), or `timeout` (reserved; current servers do not emit it).

`reply_rejected` — sent only to the client whose reply failed:

```json
{ "type": "reply_rejected", "id": "act_9e31", "reason": "already_answered" }
```

Reasons: `already_answered`, `unknown_action`, `invalid_answer`,
`resolver_unavailable`, `idempotency_conflict`, `unauthorized`.

**Live tool content.** Both the broker-created bus host and the SDK-only host send
`{type:"event", kind:"tool_execution_start"|"tool_execution_update"|"tool_execution_end", payload:{event_type,event}}`.
Tool updates carry cumulative `partialResult` snapshots: replace the prior snapshot
instead of appending. The end frame's `result` is authoritative, including when it
differs from the last update. These content frames are best-effort and are not retained
in lifecycle replay, so a replay acknowledgement without content does not prove that a
running tool produced no output.

**Who receives turn content.** Prompt owners receive their command/turn correlation. Any
other connection that negotiates `turn_stream` receives an uncorrelated copy, including
turns typed in the host's terminal; an owner that also negotiated it receives no
duplicate. `session_host_observer_v1` marks the connection as a non-demanding observer,
so it does not keep a detached host alive; it does not gate delivery. An opted-out host
withholds replay and live frames from notification-adapter connections: current adapters
negotiate the explicit `notification_router_v1` role (chat adapters also negotiate
`positioned_notification_effects_v1`), while legacy pre-router notification adapters
are recognized by their `provider_human_reply_attestation` role marker before any v3
request. The shared `session_host_observer_v1` plus `turn_stream` pair is not
notification-only: hosted-subsession routers negotiate it too (current ones also set
`subsession_router_v1`), so a legacy subsession router remains admitted, and an
unmarked pair is held conservatively only until its first non-hello frame resolves the
role. An observer-only SDK
client negotiating `session_host_observer_v1` alone remains an ordinary client and keeps
ordinary replay and live delivery. ACP attaches with `turn_stream` alone and stays
demanding; notification daemons send both. On the internal
wire, `hello` or `event_replay.capabilities` declares these opt-ins on the authenticated
connection, and replay negotiation merges with existing caps. Capabilities confer no
lifecycle or session identity authority.

`bash_folded` — a foreground bash wait became a background job. It is emitted once per fold into the replayable session event ring, so late-connecting clients receive it on `event_replay`. Its adapter disposition is `generic_safe`:

```json
{ "type": "bash_folded", "sessionId": "sess-1", "jobId": "bg_3", "generation": "bg_3:1", "reason": "steer" }
```

- `reason` is `steer` (a user steer arrived while the command had run past the 2 s grace window), `chord` (the `app.tool.backgroundFold` keybinding), `timer` (`bash.autoBackground`), or `sdk_control` (the `bash.background` control).
- A replayed frame may describe a job that has since finished. `runtime.jobs.list` is the source of truth: each running/recent job carries `metadata.backgrounded` and, whenever it is `true` because of a fold, `metadata.foldReason` with the same values.
- The `bash.background` control (C52) returns `{ backgrounded: true, jobId }` on a fresh fold, `already_backgrounded` when no wait is foldable but a running job of this session was already folded (by steer, chord, timer, or a prior control call), `no_active_bash` when nothing is running or foldable, and `not_foldable` when a live wait refused the fold.
- A `turn.steer` that folds a running bash behaves exactly like a TUI steer: the same turn consumes it at the tool boundary immediately after the fold result, and `turn.steer_status` reports it as usual.

**Optional adapter frames.** Managed adapters can render or ignore these:

| Frame | Content |
| --- | --- |
| `identity_header` | One-time per-session repo/branch/machine header; Telegram topic-capable sessions additionally carry `telegramTopicsEnabled` |
| `context_update` | Last message, task, goal, token usage, model, diff |
| `turn_stream` | Live and finalized turn output |
| `image_attachment`, `file_attachment` | Agent-produced images and files |
| `tool_activity`, `reasoning_summary` | Tool progress and finalized reasoning summaries, delivered only to clients that advertise `tool_activity_v2` |
| `activity` | Busy/idle, drives the typing indicator |
| `inbound_ack` | Delivery state of an injected user message |
| `session_closed` | Endpoint teardown; threaded adapters may delete/archive the remote conversation |
| `config_update` | Current verbosity/redact |
| `hello`, `pong` | Server capability/version, and the liveness response |
| `awaiting_input` | A foreground `bash` command printed a browser sign-in or device-code prompt and went quiet |

`awaiting_input` carries only `toolCallId`, `toolName`, and `kind` (`browser_auth` or `device_code`), never the URL, code, command, or output. It is delivered live only to clients that advertise the `awaiting_input_v1` capability and is never retained for `event_replay`. A notice detected while notification policy is provisional is held, then delivered on activation if the command is still running.

### Client → server

SDK core creates inbound frames only after Router attachment checks. External integrations
must not construct or persist them. Managed adapters send through `SessionAttachment`, and
process-isolated scripts use `gjc sdk session`.

### Adapter access to operations

Each operation has a disposition per adapter. "Chat" means Telegram, Discord, and Slack.
`generic_safe` operations are available, `machine_only` operations need a machine caller
such as the daemon CLI raw control/query hatch, and the rest are prohibited.

| Operations | Chat | MCP, ACP | Daemon CLI |
| --- | --- | --- | --- |
| Every operation not listed below: ordinary turn, ask, gate, skill, model, queue, compaction and `config.patch` controls, Q01–Q22 (including the legacy Q06–Q08 diff queries), Q34, `model.roles.get` (Q35), `composer.catalog` (Q43), `btw.read` (Q46), `btw.ask`, and `session.list` | `generic_safe` | `generic_safe` | `generic_safe` |
| Saved-session lifecycle (`session.create`, `fork`, `resume`, `close`, `delete`, `reconcile_uncertain`), `bash.background`, Q23–Q27, Q29–Q32 | prohibited | `generic_safe` | `generic_safe` |
| `session.lookup`, `session.exit_receipt`, `session.acknowledge_exit_receipt` | prohibited | prohibited | `generic_safe` |
| `turn.image.*`, `permission.*`, `operator.*`, `activity.*`, `mcp.*`, `diff.scopes`/`diff.summary`/`diff.file`, `composer.complete`, `session.info`, `btw.open`/`submit`/`cancel`/`close`, `model.role.set`, `model.defaults.write`, `model.select`, `model.profile.select`, `config.write`, broker `session.revise` | prohibited | prohibited | `machine_only` |
| `auth.*` and `provider.*` secure-local operations, `session.spawn`, and per-session controls equivalent to lifecycle or raw bash execution | prohibited | prohibited | prohibited |

Three groups belong to the attaching host rather than to an adapter user:
`host_tools.register` and `host_uri.register` are `provider_only` on ACP and prohibited
elsewhere; reverse requests (R01–R06) are `provider_only` on ACP and `machine_only` on
the daemon CLI; `session.get_endpoint` is `machine_only` on ACP and the daemon CLI.

These dispositions govern generic operation requests. Telegram's `/session_*` commands are
separate: they call `SessionLifecycleService` directly.

### Session checkpoint (Q30)

`Q30` / `session.checkpoint` captures the transcript and the event-stream position in
one step. It returns `{ checkpointToken, checkpoint, revisionId, issuedAt, expiresAt }`.
`checkpoint` holds the position (`revision`, `generation`, `seq`) and whether the session
was `idle`. A host that cannot capture both atomically returns `unavailable`.

The checkpoint marks a position; delivering events from it is the client's job. To go
from history to live events:

1. Attach to the session and buffer the live events that arrive.
2. Request the checkpoint, then read the transcript with Q01 (`transcript.list`). Pass the
   token as `input.checkpointToken` in the first request only. Until `page.complete` is
   true, request the next page with `page.continuationCursor` as the top-level `cursor`,
   without the token.
3. Send `event_replay` with `sinceGeneration` and `sinceSeq` from `checkpoint`.
4. Discard buffered events at or before the checkpoint position. Merge the rest with the
   replayed events, dropping duplicates by `generation` and `seq`. Events without a
   position are live-only; keep them in arrival order.

A `gap` in the response (`sequence_gap` or `generation_reset`) means the replay is
incomplete. Repeat from step 2 and re-run the queries listed in `gap.resyncQueries`.

A token is single-use and valid until `expiresAt`. Q01 accepts it only on the connection
that received it, and sending it on another connection uses it up; Q30 can exchange an
unused one on another connection. A `page.continuationCursor` always stays with its
connection.

To reconnect, attach with the same capabilities and buffer live events as in step 1. Then
replay from a position you saved:

- **The last event you handled:** send `event_replay` with its `generation` and `seq` as
  `sinceGeneration` and `sinceSeq`. This needs no token.
- **An unused token:** send Q30 on the new connection with the token as
  `input.checkpointToken`. It returns a new token and the original `checkpoint`. If you
  have not read the transcript yet, read it with the new token as in step 2. Then replay
  from that position.

Merge as in step 4, dropping an event only when you have already handled the same
`generation` and `seq`. A `gap` means the same as above. Live-only events sent while you
were disconnected cannot be replayed.

If the connection closed while you were paging the transcript, request a checkpoint without
input and read the transcript again from its first page. Replay from your earlier position,
not the new checkpoint: the last event you handled, or the first `checkpoint` if you had
handled none. Replayed events can repeat rows that the new transcript already contains.

If you have neither, or the host rejects the token, start again from step 1. Q30 without
input marks the current position, so replaying from it skips the events you missed: read
the transcript again and re-run the queries whose state you keep.

`gjc sdk session tail` uses this attach, checkpoint, replay, and merge order, and reports
a gap as `retention_gap`. With `--after-transcript-id`, its `--cursor` option resumes from
a saved token, but a resumed tail does not report events the host no longer retains.

### Session-local control lifetime

Use fresh controls after a native transition settles; previously returned views and opaque
references stay retired. Cached control views renew after context clear, authorized native
cwd/transcript moves, or committed native logical-session cleanup, including cold forks.

- Before-move callbacks retire old views. Fresh controls stay retryably unavailable until the native exclusive writer and all callbacks settle.
- Only actual native commit or restored-predecessor abort evidence authorizes a new relocation checkpoint. The cwd counter alone never does, and generation changes alone cannot authorize identity changes.
- An observed unauthorized owner mismatch is rejected permanently, even after restoration or later cleanup. Canonical native logical-session cleanup can establish a new binding after native settlement.
- Native precommit reentry is rejected before nested move/abort callbacks.
- SDK invalidation never vetoes native cwd moves or session-transition cleanup. Factory-resource ownership and the native executor/unknown-effect cleanup admission barriers apply throughout; view retirement and relocation grant no new capabilities.

## Turns

### Prompt acceptance, termination, and reconciliation (Q26)

`turn.prompt` returns `{ accepted: true, commandId, turnId, clientRef? }` only after its
asynchronous preflight accepts the prompt. That receipt is a durable, **non-terminal
pending claim**. The SDK later finalizes it with exactly one `SdkPromptTerminalOutcome`;
cleanup may follow only after the claim is durable.

`runtime.capabilities.promptTerminalOutcomeVersion` is `1` when this contract is
available. The normalized TypeScript terminal outcome is:

```ts
type SdkPromptTerminalOutcome =
	| {
			kind: "stopped";
			reason: "end_turn" | "max_tokens" | "max_turn_requests" | "refusal" | "cancelled";
			provenance: "agent" | "client_cancel";
	  }
	| {
			kind: "failed";
			code: "prompt_failed" | "prompt_deadline_exceeded";
			message: string;
			provenance: "agent_failed" | "deadline";
			phase: "submission" | "post_start";
			category: "provider_transport" | "provider_rejected" | "agent_runtime" | "deadline" | "unknown";
			providerCode?: string;
			providerDiagnostic?: {
				category:
					| "auth"
					| "rate_limit"
					| "quota"
					| "context_limit"
					| "invalid_request"
					| "provider_unavailable"
					| "unknown";
				httpStatus?: number;
				code?: string;
				evidence: "structured_status" | "structured_code";
			};
	  };
```

#### Reading an outcome

`Q26` / `turn.result` is the authoritative public reconciliation query, scoped to the
same live session runtime. Callers supply `kind: "prompt"` or `kind: "skill"` with exactly
one selector. `turn.prompt_status` remains a legacy prompt-only alias that
injects `kind: "prompt"`.

Assign one fresh `clientRef` (a trimmed, non-empty string of at most 128 characters) to
each logical prompt, so that a lost acknowledgement can be recovered through the
broker-bound CLI:

```sh
gjc sdk session raw query <sessionId> --query turn.result \
  --json-input '{"kind":"prompt","clientRef":"request-018f"}'
```

The alternate selector is
`{"kind":"prompt","commandId":"command-id","turnId":"turn-id"}`. Cursors, partial
generated-ID pairs, mixed selectors, and extra selector fields are rejected.

| `status` | Meaning |
| --- | --- |
| `admitted` | The host generated `commandId` and `turnId` but still runs its preflight (for example a pre-prompt compaction) and has not acknowledged the submission |
| `accepted`, `in_flight` | Accepted, and then started; the pending claim is never exposed as an outcome |
| `terminal_ok`, `failed` | Finalized |
| `unknown` | Evicted or never recorded: the outcome is unknowable, which does not mean that execution did not occur |

Known records include `acceptedAt`; in-flight and terminal records add `startedAt`
and/or `terminalAt`; finalized records include `outcome`; failed records also include a
bounded sanitized `error.code` and `error.message`.

Every prompt and skill status response includes `receiptState`: `absent` for active
records; `present`, `missing`, or `unknown` for terminal records; `unknown` for an
unknown lookup. Ordinary success requires `status: "terminal_ok"`,
`receiptState: "present"`, and readable non-empty text or an artifact path. A failed
execution may retain a partial `present` receipt. Legacy version-1 reconciliation
records lack this additive field and project `unknown`.

A submission whose preflight is rejected or cancelled, including by the requester
connection closing, reports `failed` with `receiptState: "missing"`: it never ran and leaves
no durable prompt execution record. The host's transient preflight admission ledger may
still retain a query-visible non-admission for that `clientRef` (`status: "failed"`,
`error.admitted: false`) until the same `clientRef` is admitted again or the host restarts;
that transient failure is not a durable prompt record. A `model_not_selected` refusal follows
the same contract: `turn.result` can report the failed preflight result with
`error.admitted: false`, while the reservation is released so the same `clientRef` can be
submitted again on retry. When another process holds the session under
enforced [session ownership](./session-ownership.md), a turn is refused with
`live_session` and the holder's details. An accepted prompt whose continuation is refused
because its model is no longer available with the provider's current configuration fails
with `error.code: "model_unavailable"`, `outcome.providerCode: "model_unavailable"` and
`category: "agent_runtime"`; its fixed message asks you to choose the model again. No
provider was asked to resume the turn, though the accepted turn may already have called the
provider before the refusal. A provider that itself reports `model_unavailable` is a provider
failure: its error code stays `provider_rejected` or `provider_http_<status>`, and the outcome
never carries the local classifier or its recovery message. If the same failure also carries
an independent transport code such as `server_is_overloaded`, `outcome.providerCode` keeps
that code and `category` remains `provider_transport` (transient). Recovery and replay keep a
record's own classification: a stored outcome with `providerCode: "model_unavailable"` and
any category other than `agent_runtime`, as older hosts recorded a provider 404, stays
`category: "unknown"` with the standard message.

Correlated `agent_failed` is a sanitized, nonterminal diagnostic. It may arrive while the
prompt is still `accepted` or `in_flight`; it carries no finalized `outcome` and does not
prove that the exact run and its tools have settled. The correlated `agent_end` carries
the terminal `outcome`, and a finalized Q26 record remains the authoritative result.
Correlate these frames with Q26 by the prompt identifiers; never infer terminality from a
failure diagnostic, stream activity, or an earlier pending claim.

#### Retrying

`turn.prompt` is ordered and non-idempotent. Its envelope `idempotencyKey` does not
replay a response or produce `idempotency_conflict`. A retained duplicate `clientRef`
fails before execution with `client_ref_conflict`. Never reuse a `clientRef` as a retry
mechanism: after eviction the same value can identify a new prompt while the old outcome
remains unknown. Resolve an ambiguous response through `turn.result` instead of
replaying the prompt.

#### Provider diagnostics

`providerDiagnostic` is an optional, additive classification of *why* the provider
refused, so a caller can tell an auth rejection from a rate limit or an upstream outage
without parsing text. Only a provider adapter mints it, from structured provider metadata
(an SDK HTTP error or an explicit SSE protocol error envelope); message text, response
headers, request IDs and the legacy heuristic HTTP status never produce one.

- `httpStatus` is an integer in `400..599` and is absent for an error delivered inside an HTTP 200 stream.
- `code` is a canonical token from a closed allowlist, never a raw provider string. An unsupported code is discarded, while an independently valid status may still classify.
- Contradictory evidence (a status that disagrees with the code, a conflicting nested code, an out-of-range status, an unreadable field) yields no diagnostic.
- `billing_error` maps to `unknown`, not `quota`; `quota` and `context_limit` are reserved and are not emitted by the current adapter.

The field never changes the outcome it accompanies: `code`, `message`, `provenance`,
`phase`, `category`, `providerCode`, receipt state, retry and fallback behaviour and CLI
exit codes are identical with or without it. Records without the field stay valid, and a
decoded or persisted diagnostic that fails revalidation is stripped while the record is
kept. A late `agent_failed` may fill a diagnostic that a settled failure is missing; it
never replaces an existing one and never rewrites the settled terminal.

#### Durability and retention

Reconciliation state survives client disconnect/reconnect. With the session-private
durable store (`.sdk-reconciliation/`), accepted and terminal prompt records also survive
**GJC session-process restart** for the same session identity within capacity, subject to
crash-consistent fsync.

An ordinary non-terminal prompt record at restart finalizes its pending outcome and
receipt state. A prompt with the explicit `deadlineRecoveryPending` marker is the
exception: it remains `accepted` or `in_flight`, and Q26 does not expose its staged
pending outcome while the SDK retains a durable recovery owner. A restart does not
recreate a missing exact-run/tool observation, so the outcome stays private until a real
terminal event or new settlement evidence arrives. If ownership or settlement remains
uncertain, the record stays nonterminal and recoverable; it is never converted into a
synthetic deadline failure. A stopped prompt without receipt evidence becomes
`terminal_ok + missing`; failed prompt or skill settlement without body evidence becomes
`unknown`.

Active records are capped at 128 per kind and are never aged into terminal. Terminal
records are capped at 256 per kind and evicted oldest-terminal first, with no age-based
eviction. Reconciliation stores no prompt, transcript, credential, or provider-response
body.

### Skill invoke reconciliation

`skill.invoke` accepts optional `clientRef` and returns
`{ accepted: true, commandId, turnId, clientRef?, name, path, lineCount?, args? }` after
durable/preflight accept (SDK control path), before the skill completes. Query its status
with `turn.result` and `kind: "skill"`; `skill.invoke_status` remains a legacy skill-only
alias that injects the same `kind`. Kind-scoped indexes mean prompt and skill `clientRef`
values never collide. Skill records use the same capacity and retention limits, but an
active skill record at restart settles with `error.code = process_restart`.

### Harness prompt correlation contract

The harness control plane requires the host capability `turn_prompt_correlation_v1` in the SDK hello
`capabilities` list before dispatching a prompt. A compatible host must provide the minimum contract:

- `turn.prompt` accepts `clientRef` and returns `{ accepted: true, commandId, turnId?, clientRef }`.
  `clientRef` is the correlation identity for one logical prompt (`turn.result`); `turn.prompt` is
  ordered and non-idempotent, so it is not an idempotency key. The host rejects a repeated `clientRef`
  while the retained record still exists, and reusing the value after terminal-record eviction may
  admit another prompt. `commandId` is host-assigned and is never assumed equal to `clientRef`.
- Live `agent_start` (and terminal) lifecycle frames for that invocation carry the accepted
  `commandId`. An uncorrelated host-originated turn or a start frame without that exact `commandId`
  never counts as platform acceptance, including when the prompt ACK succeeded.
- `turn.result` with `{ kind: "prompt", clientRef }` returns the durable host prompt record
  (`admitted`, `accepted`, `in_flight`, `terminal_ok`, `failed`, or `unknown`) so a replacement harness
  owner can reconcile after owner loss or SDK reconnection. `admitted` carries the host-generated
  command identity for preflight-in-progress submissions.

Before sending, the owner publishes a crash-durable dispatch intent containing only the target session,
`clientRef`, and prompt digest (never prompt text): the staged file is synced before its atomic rename, and on
platforms with directory fsync the containing directory is synced before the prompt is sent; if that
directory-entry barrier cannot be completed (for example, a mode 0300 directory that cannot be opened
for fsync), dispatch fails closed before the host receives the prompt. A pending dispatch record observed
as `admitted` while preflight is still running may persist the host correlation
(`commandId`/`turnId`) before the ACK; it remains fenced as pending, not accepted. Acknowledged state
(the `acknowledged` phase and `promptCommandId`) is written only after the ACK. Session state written
before the durable-intent schema
version (v1 and v2) without an intent is treated as ambiguous and fenced at startup rather than allowing a
duplicate dispatch. If the owner terminates after host execution but before that write, or the host returns an
`unknown` result, the replacement owner refuses a second dispatch and records an unresolved
`dispatch-outcome-unknown` blocker instead of retrying work whose first execution cannot be proven or
fabricating completion. Explicit pre-admission refusals clear the invocation's own intent so the request
remains retryable. Known pre-acceptance host rejections (including `busy`) are published with
`admitted: false` on both the control response and `turn.result`; a synchronous SDK send failure
before frame handoff is also marked `admitted: false`. Only proven non-admission clears the matching
intent; failures after frame handoff and ambiguous outcomes remain fenced as uncertain. A legacy
schema-v1 `started` session is exempted from the ambiguous-dispatch fence only when recovery persisted
a durable `ownerNeverStarted` proof (no lease, endpoint, owner-run evidence, dispatch intent, or prompt
identity); other ambiguous v1 states remain fenced. Both the SDK-only Bun host and the native
notifications host advertise `turn_prompt_correlation_v1` (the native host advertises it only while a
live raw-frame consumer is attached). Hosts without the capability are rejected
before dispatch when capability evidence is available. Acknowledged dispatches are reconciled again after transport reconnect, while correlated
`agent_failed` diagnostics retain the fence until the actual `agent_end` terminal boundary.

### Correlated steer acknowledgement (Q31)

`turn.steer` accepts an optional `clientRef` (trimmed, non-empty, at most 128
characters). When present, GJC
hashes the exact validated steer text with SHA-256 and durably reserves `dispatching`
before queueing. The result contains `sessionId`, `clientRef`,
`status: accepted | rejected | uncertain`, known `acceptedAt` or `terminalAt`, and bounded
error metadata; it never echoes text.

Replay the same `clientRef` with the same text to recover the retained result without
dispatching again. Reuse with different text returns `client_ref_conflict`. A live
`dispatching` record and a restart during dispatch both project `uncertain`; GJC never
automatically redispatches an ordered control whose first effect is unknowable. Query the
same session with:

```json
{ "type": "query_request", "query": "turn.steer_status", "input": { "clientRef": "steer-018f" } }
```

Q31 returns `accepted`, `rejected`, `uncertain`, or `unknown` and never dispatches work.
Settled steer records share the 256-record oldest-terminal-first capacity bound with no
age-based eviction; live dispatching records are not terminal-evicted. A `turn.steer`
without a `clientRef` is non-idempotent. Version-1 reconciliation remains additive, and
only the digest plus bounded metadata is stored, never steer text.

### Cancellation outcomes

`turn.abort` returns a typed disposition:

- `{ aborted: true }`: the caller's own run, preflight, or queued submission was cancelled.
- `{ aborted: false, turn: "no_active_turn" }`: no active run belongs to the caller, and it had nothing of its own to cancel.
- `{ aborted: false, reason: "queue_terminal_unconfirmed" }`: a queued submission's terminal could not be confirmed.

`aborted: false` never means that another prompt was cancelled.

#### Terminal abort

`turn.abort` with `mode: "terminal"` records its outcome durably. It accepts only
`mode`, `scope` and `operator`, and requires an envelope `idempotencyKey` of 1–128
UTF-8 bytes; other fields or values return `invalid_input`. `scope: "turn"` (the
default) stops the current turn and leaves its owned background work running, so that
work's completion can resume the session. `scope: "owned"` also stops the owned work
it can prove belongs to the turn. `operator: true` lets a local operator stop another
connection's turn; it must arrive through the Broker (otherwise `operation_prohibited`)
and needs `confirm: true`. The
result's `turn` is `stopped`, `no_active_turn`, `no_effect`, `no_store` or `uncertain`,
and only `stopped` proves that the turn ended.

#### Request-owned queue cancellation

On an SDK-only host, an ordinary abort cancels a snapshot of its authenticated
requester's already-admitted preflights, including a prompt accepted durably but not yet
started. It cancels those per-request controllers without borrowing another run's abort
authority; foreign admissions and later pipelined requests are outside the snapshot. A
local `aborted: true` acknowledges cancellation; it is not a durable execution terminal.
For already-accepted work, recover the original `clientRef` through `turn.result`.
Unconfirmed terminal persistence stays uncertain and never permits mutation replay.

A prompt diverted into steering changes owner when it is consumed:

- **Before consumption** it retains its own queue-removal capability, and cancelling it must not abort unrelated active work. Confirmed queue removal settles only that submission, without waiting for an unrelated run. Retired queue authority cannot be reused to abort the root run.
- **After consumption** its durable completion belongs to the exact consuming run and cancellation domain. A trusted natural terminal settles each joined accepted prompt with its own correlation.
- **The terminal lease** is suspended by confirmed queue residence. Actual consumption or own-run promotion starts a fresh bounded lease, renewed only by attributable progress in the same consuming run and cancellation domain.

A deterministic cancellation receipt waits for that submission's durable terminal; held
or failed persistence remains uncertain, including on same-key replay. Session teardown
retires joined attribution, and late predecessor progress or terminal events cannot adopt
or settle a successor. Transport or delivery failure alone does not prove that execution
settled and does not retire a live unsettled execution owner.

#### Abort and prompt

`turn.abort_and_prompt` carries the same authority. When the requester owns the active run,
that run is aborted and the replacement is submitted as an ordinary prompt with the usual
acceptance result; in an idle session the replacement is simply submitted. When the
requester does not own the active run (another connection's prompt, or a turn the host
started itself, such as an interactive terminal turn), nothing is aborted: the replacement text is queued as a steer
bound to that exact running turn, and other connections' pending prompt preflights stay in
place. Successful queue admission returns
`{ accepted: true, commandId, turnId, aborted: false, queuedAs: "steer" }`. It
acknowledges queue admission; it does not show that the running model consumed the text.

- **With an `idempotencyKey`,** the steer is recorded durably under the key. A retry with the same key returns the recorded steer, with the same `commandId` and `turnId`, without queueing the text again or starting a replacement run, even after the targeted run has ended. Reusing a key with different text returns `client_ref_conflict`.
- **If the captured run ends** before queue admission, the request is rejected without delivery. An unconsumed fallback is removed when its target run ends, never promoted to a follow-up. A keyed rejection is durable, so retrying the same key cannot send it to a later run.
- **If queueing succeeded but recording acceptance failed,** the result has `accepted: false` and `status: "uncertain"`. Reconcile using the **same** `idempotencyKey`; a new key could duplicate the delivery.
- **If retention evicted the recorded steer** between the replay lookup and its durable reservation, the fresh reservation is rejected at queue admission, because a same-key replay is fenced to no run.
- The `abort-and-prompt:` prefix is reserved for internally derived steer references; explicit `turn.steer` requests cannot use it as their `clientRef`.

Coordinator force-send and force-delegate record a steer disposition, remove the
synthetic replacement turn, and retire the prompt reservation in one transaction. No crash
can leave a recorded steer next to a phantom active turn, and an exact-key replay re-runs
the same idempotent transition and never dispatches again.

### Execution deadlines and inactivity limits

| Setting | Default | Range | Role |
| --- | --- | --- | --- |
| `sdk.promptDeadlineMs` | `3_600_000` | `[60_000, 86_400_000]` | Inactivity lease, snapshotted when the prompt is durably accepted |
| `sdk.promptMaxRuntimeMs` | `21_600_000` | `[60_000, 86_400_000]` | Hard maximum runtime from `acceptedAt` |
| `sdk.flushWorktreeOnDeadline` | `true` | boolean | Autosave when a deadline retires a prompt |

Both limits accept only safe integers, and there is no disable value. Terminalization has a
fixed `10_000` ms grace period, which is not configurable.

Only **attributable** progress for the exact accepted `commandId`/`turnId` renews the
lease: `tool_execution_start`, `tool_execution_update` and `tool_execution_end` observed at
the prompt/agent runtime boundary. A long-running tool that streams partial results, such
as a multi-minute compile, therefore keeps its lease. Heartbeats, streaming text/thinking
deltas, retries, other turns/sessions, and unrelated session noise do not. A renewal moves
the deadline to `lastProgressAt + sdk.promptDeadlineMs`, capped at
`acceptedAt + sdk.promptMaxRuntimeMs`, so a wedged or continuously noisy prompt still
reaches a deterministic terminal outcome. Out-of-order delivery never shortens the lease.

At expiry, the SDK fences the exact accepted prompt's run and waits for its dispatched
tools to settle before publishing `prompt_deadline_exceeded`. A cancellation produced by
that fence does not replace the timeout failure with a successful `cancelled` result. If
exact run or tool settlement cannot be proven, Q26 remains `accepted` or `in_flight`, the
pending outcome stays private, and no terminal frame is published until recovery proves
settlement. A controlled terminal failure reaches ACP as JSON-RPC `-32603` with `data.code`
of `prompt_failed` or `prompt_deadline_exceeded`.

`sdk.flushWorktreeOnDeadline` autosaves uncommitted changes in the session's linked
worktree as a WIP commit when a deadline retires a prompt. A primary checkout is a
directory the session does not own, so there the flush requires an explicit `true` written
in the user/global config or a runtime override; a project `.gjc/settings.json` or
`.gjc/config.yml` does not count. Without that opt-in the flush is skipped and the prompt
still terminalizes. The WIP commit excludes the active agent directory's `sdk/` and the
session's runtime files under `.gjc/state/sdk/`, `.gjc/state/chat/sdk/` and
`.gjc/state/.sdk-reconciliation/` relative to its working directory. This covers the
bus's default local state, not reconciliation files beside a custom transcript elsewhere.
If an SDK state link points back into the worktree, the autosave warns and stops rather
than risk omitting project edits or committing session state. Staged changes, intent-to-add
entries and unresolved conflicts in excluded paths also stop the autosave without moving
HEAD or replacing the index.

### GJC-private SDK image staging

Authenticated machine attachments can stage image bytes within the private SDK's **256 KiB
frame limit**. These controls are internal to the GJC SDK: they are not ACP methods, MCP
tools, or a public image capability. When installed, `runtime.capabilities` lists
`turn.image.begin`, `turn.image.append`, `turn.image.finish`, and `turn.image.discard`.

1. `turn.image.begin` takes `{ mimeType, byteLength, sha256, batchId? }` and returns
   `{ id, nextSequence: 0 }`. Supported formats are static PNG, JPEG, WebP, and GIF;
   animated PNG, WebP, and GIF images are rejected. The digest is lowercase SHA-256
   of the original bytes. Each image is at most 20 MiB.
2. `turn.image.append` takes `{ id, sequence, data }`, with canonical base64 encoding
   of at most 96 KiB decoded bytes, and acknowledges `nextSequence` and
   `receivedBytes`. Sequence numbers must be contiguous.
3. `turn.image.finish` takes `{ id }` and validates size, digest, MIME, dimensions,
   static-image policy, and decoding. `turn.image.discard` takes `{ id }` to abandon an
   unredeemed upload.
4. `turn.prompt` can take `stagedImages: [{ id }]` instead of `images`. Redemption is
   atomic, ordered, one-shot, and scoped to the same authenticated connection and
   session. Image-only prompts may use `text: ""`; direct and staged images cannot
   be mixed. Provider input retains the original bytes and MIME, without transcoding.

A retained `clientRef` returns `client_ref_conflict` before staged-image redemption.
Missing or consumed staged IDs return `image_upload_unavailable`; a closed session or
connection returns `resource_gone`.

#### Host requirements

A custom host transport must provide authoritative live-connection membership and the
host's internal read-only definitive exact-run settlement observer; otherwise the controls
are not installed. The observer waits for ledger settlement events independently of socket
or host lifetime, without polling or a bounded snapshot. The notifications host also
requires its internal run-domain and terminal-owner observers and active-handle accessor
before advertising staging.

#### Limits and expiry

| Limit | Value |
| --- | --- |
| Outstanding uploads, and images per prompt | 16 each |
| Per-session upload-source and accepted-source admission | 64 MiB each, tracked separately |
| Shared process budget (source bytes, accepted base64 storage, transient decode memory) | 256 MiB |
| In-flight `finish` | One per session; another session can decode concurrently when process capacity permits |
| Expiry without valid progress | 120 seconds |

Optional same-owner `batchId` progress renews only live peers. Stock hosts remove
unredeemed leases on disconnect. Custom transports should forward close notifications for
immediate reclamation; every access, including async decode completion, also rechecks
liveness, and a missed close notification cannot extend the expiry deadline.

#### Releasing accepted capacity

Accepted image capacity belongs to the consuming execution, not the socket. It is released
only by one of these:

- failed admission or confirmed queue removal, for an execution that never ran;
- a positive refusal by the execution producer of that exact queued invocation before it starts. The reservation retires after the enqueue producer returns; the prompt is a failed prompt, not a queue cancellation, and normal durable-publication rules apply;
- an exact resource-settlement proof, once execution has started or might have.

Disconnect, queue residence, an unrelated terminal, uncertainty, promotion into an own-run,
missing lifecycle events, a generic error, and teardown are not release proof. Acceptance
or cancellation does not prove that an unadopted producer has stopped retaining images, and
even an attributed cancelled `agent_end` or transport teardown may leave tools running.

Each retiring reservation has one event-driven settlement continuation, with no polling or
observation cutoff. A late exact settlement releases its capacity even after transport or
host teardown, and shutdown does not wait for a still-live producer. Unknown runs,
quarantine, and observer failures retain capacity and produce a process-level diagnostic.
The ledger makes quarantine irreversible, so quarantined executions stay charged for this
process's lifetime, as does an adopted execution without an exact resource handle or owning
domain. Internal budget snapshots expose retained process source/accepted and transient
charges.

### ACP prompt images and passthrough turns

ACP's public contract remains `session/prompt` with `ContentBlock.image`
(`type: "image"`, base64 `data`, and `mimeType`), negotiated through
`agentCapabilities.promptCapabilities.image`. See the pinned
`@agentclientprotocol/sdk` schema and the upstream [content specification](https://agentclientprotocol.com/protocol/content).
That capability does not advertise `turn.image.*` or `stagedImages`, and the generic
`_gjc/sdk/control` passthrough refuses them.

Images that fit stay inline. When a prompt's inline images would push the `turn.prompt`
frame past 256 KiB, the ACP agent itself stages each image through `turn.image.*` (96 KiB
chunks, `batchId` = the prompt's `clientRef`) during prompt preflight and sends
`stagedImages` instead. Only the text-only frame is still bound by the cap: oversized
prompt text is rejected before dispatch. A cancel, watchdog expiry or staging failure
before dispatch discards every staged ID, and a definitive `turn.prompt` rejection discards
the IDs it was handed.

A turn an ACP client submits through the generic `_gjc/sdk/control` passthrough
(`turn.prompt`, `turn.follow_up`, `turn.abort_and_prompt`, `skill.invoke`) is owned by
that client's SDK connection, so the bus sends the turn's frames to it correlated to the
control response's `commandId`/`turnId`. No `session/prompt` owns that turn, so the ACP
agent publishes its output as `session/update` notifications until the turn's terminal.
The agent holds correlated frames that arrive while the control response is in flight
and publishes them in order once the response names the turn. A replacement that was
queued as a steer starts no turn of its own. Correlated output of turns the client did
not submit, and of prompts it cancelled, stays unpublished.

## Asks, workflow gates, and approvals

Four surfaces let a remote caller answer something a session is waiting for:

| Waiting item | List | Answer | Identity |
| --- | --- | --- | --- |
| Active presentation of an ask or gate | `action_needed` frame | generic `reply` | presentation `id` |
| Ordinary attended TUI ask | `ask.requests.list` (Q34) | `ask.answer` (C06) | request `id` |
| Durable workflow gate | `workflow.gates.list` (Q12) | `workflow.gate_answer`, `workflow.plan_approve` | `gate_id` |
| External tool permission | `permission.requests.list` (Q33) | `permission.respond` (C59) | request `id` and an offered `optionId` |

Each identity works only on its own surface.

### Answer semantics

A remote reply answers a pending ask in every session state:

- **Interactive / TUI mode:** the ask tool races the local selector against the
  remote reply, and the first valid answer wins. A client submits generic `reply` using
  the active presentation `id`; a local answer emits `action_resolved`
  (`resolvedBy: "local"`) and that presentation becomes non-repliable.
- **SDK workflow gate:** generic `reply` still uses the active presentation
  `id`, never `workflowGateId`. The resolved gate drives the session the same
  way a local answer would.

A session has at most one active answerable presentation. Interactive asks and durable
workflow gates are serialized; further Q12 gates wait in a durable queue. A same-server
reconnect replays the active `action_needed` with the same presentation ID. After a process
restart, previously pending or accepted-but-unadvanced records become quarantined
diagnostics, and a reconstructed workflow remints fresh durable gate and presentation IDs.
Terminal, stale, and reissued action IDs never regain authority.

Generic and direct controls may race. Once the native generic claim is acquired, it wins; a
direct control that atomically retires the exact unclaimed active presentation first wins
instead. Losing direct controls fail without advancing the gate, and losing generic replies
are stale/non-repliable. Clients must not retry by matching text, durable IDs, or
presentation history, and must fail closed when session or action identity is unsafe or
ambiguous.

### Ordinary interactive asks (Q34 / C06)

`ask.requests.list` (`Q34`, first released in 0.20.0; 0.19.3 does not expose it) lists
pending ordinary **attended TUI** asks, and `ask.answer` (`C06`) answers exactly one listed
interaction. Workflow gates have their own list, so an empty ask page does not imply that
no workflow gate is pending. Use the Router-issued attachment's existing query/control
methods; no terminal parsing or PTY input is needed.

Session query request (inside the existing attachment envelope):

```json
{ "type": "query_request", "id": "q1", "query": "ask.requests.list", "input": {} }
```

The response uses the normal bounded, revisioned query page and continuation cursor
contract; input fields are rejected. Each item has these fields:

| Field | Meaning |
| --- | --- |
| `id` | Opaque, single-use interaction identity |
| `questionId` | Opaque logical question identity (always present) |
| `sessionId`, `question` | The session and the question text |
| `options` | Exact answer values |
| `interaction` | `selector`, `custom_editor`, or `clarification_editor` |
| `controls` | Typed controls |
| `answerSchema` | JSON Schema for the **answer**, not the envelope |
| `multi`, `selectedOptions`, `recommendedIndex`, `timeoutMs` | Optional state |
| `transitionCount` | Optional count of trailing synthetic Other/clarification options |
| `editor: { title, prefill }` | Optional; `prefill` is initial editor content, not a live stream of unsubmitted terminal keystrokes |

Example response:

```json
{
  "id": "q1", "ok": true,
  "page": {
    "items": [{
      "id": "opaque-request-id", "questionId": "opaque-question-id", "sessionId": "session-id",
      "question": "Which color?", "options": ["Red", "Blue", "Other (type your own)"],
      "interaction": "selector", "multi": false, "selectedOptions": [],
      "transitionCount": 1, "controls": [],
      "answerSchema": { "oneOf": [{
        "type": "object", "additionalProperties": false, "required": ["kind", "value"],
        "properties": { "kind": { "const": "value" }, "value": {
          "type": "string", "enum": ["Red", "Blue", "Other (type your own)"]
        } }
      }] }
    }],
    "complete": true, "revision": "opaque-revision"
  }
}
```

#### Answering

Answer with an exact listed option, editor text, or enabled typed control:

```json
{ "type": "control_request", "id": "a1", "operation": "ask.answer",
  "input": { "id": "opaque-request-id", "answer": { "kind": "value", "value": "Blue" } } }
```

The only other answer shape is
`{ "kind": "control", "controlId": "navigation_forward" }`, and only when that
control is listed and enabled.

- Multi-select values **toggle one option**; query again after each toggle, then use the enabled Next/Done control.
- To give free text, select Other or clarification by its exact published value, re-query for the new editor ID, then submit non-whitespace text. Entering or leaving the terminal's inline editor also rotates the public ID.
- Never reuse an `id` across transitions.

`questionId` stays stable across toggles, selector/editor/back transitions, and revisiting
a question within the same invocation. It is minted once per logical question per tool
execution, so different questions or later tool calls have different identities even when
their text and author-supplied question IDs match. Use `(sessionId, questionId)` to identify
a desktop question card and `id` to bind an answer to its current interaction. Do not derive
either ID from question text.

#### Settlement and errors

`ask.answer` waits for the existing AskTool receipt settlement, not just queue acceptance:

```json
{ "id": "a1", "ok": true, "result": {
  "id": "opaque-request-id", "sessionId": "session-id", "settlement": { "kind": "commit" }
} }
```

Only `commit` means an answer was committed. `settlement` can instead be
`{ "kind": "resolve_without_commit", "reason": ... }` (for example `toggle`,
`other_transition`, `clarification_transition`, `clarification_submitted`,
`empty_navigation`, `aborted`, or `shutdown`) or `{ "kind": "invalid", "reason": ... }` when
AskTool rejects the submitted response under its existing semantic limits. A receipt says
nothing about notification delivery.

| `error.code` | When |
| --- | --- |
| `invalid_input` | Malformed envelopes, unsupported values/controls, extra answer keys, and blank editor text; the request is not consumed |
| `stale_request` | Unknown, wrong-session, already claimed, completed, or transitioned IDs |

The control's session comes from its attachment, not a caller-supplied session ID.

Local answers, notification answers, SDK answers, cancellation, timeout, and session
teardown all remove pending rows. Local and remote races use the same AskTool receipt
lifecycle and cannot both commit. The first valid remote submission claims the ID
atomically, but a local answer already winning the race can still settle it as
`resolve_without_commit/aborted`. Local renderer rejection also settles a losing submitted
receipt without commit, including in the same synchronous tick. Cancellation and shutdown
actively end the wait even when a renderer does not reject its promise on abort, and
shutdown fences already submitted remote replies.

Query pages are snapshots, not leases: a continued page may contain IDs that have since
become stale. Poll with a fresh query for live state, and re-query after stale replies or
uncertain transport outcomes instead of replaying a consumed ID. Observation and attachment
do not replace terminal or notification answer sources, and disconnecting an observing app
does not cancel the terminal's question.

### Durable workflow controls and Q12

`workflow.gate_answer` and `workflow.plan_approve` operate on the durable Q12
`gate_id`, not `action_needed.id`. Neither control accepts a presentation ID, remaps an old
ID to a reminted gate, or uses heuristic matching. Process-isolated operators use the
raw-control flow documented in the [SDK session CLI guide](./sdk-session-cli.md).

**`expectedSessionId`.** Managed adapters bind it from their current Router-issued
attachment, and new clients must send it now. A supplied session mismatch is rejected before
the gate resolver runs. Omission remains accepted and audited for the entire SDK v3 line so
deployed v3 control clients continue to work. The field cannot become mandatory, or be
removed from the controls, before SDK v4 and at least one full published deprecation
release/window with deployed-client notice.

**Q12 records.** Q12 (`workflow.gates.list`) exposes durable query records and additive SDK
v3 diagnostics:

| `tag` | `id` | Other fields |
| --- | --- | --- |
| `pending` | `pending:<gate_id>` | The gate's workflow fields including `gate_id`, and `answer_recorded: false` |
| `accepted` | `diagnostic:<gate_id>` | `answer_recorded: true`, `resolved_at`, and one `post_accept_disposition`: `accepted`, `terminalized`, `advanced`, `continuation_lost`, or `unknown` |
| `quarantined` | `diagnostic:<gate_id>` | `answer_recorded`, and optional `lifecycle` containing `state: "quarantined"`, its restart reason, `quarantinedAt`, and an optional `supersededByGateId` after a remint |

`post_accept_disposition` lets an operator distinguish a gate still waiting for continuation
from one whose answer was durably advanced. When available, every record also carries the
originating `runtime_turn_id`; raw answers and derived answer values are never exposed.
Diagnostics are query-only: they cannot be routed, answered, or promoted. Treat Q12 as the
durable status surface, not as generic-reply authority.

### Coordinator MCP question pull loop

The Coordinator MCP bridge is a separate, public-safe pull surface for external coordinators.

1. `gjc_coordinator_list_questions` requires `session_id` and reconciles pending `workflow.gates.list` rows on every call, returning bounded public `questions`, `diagnostics`, and `reconciliation`. It accepts `status: "pending"`; `status: "open"` remains a compatibility alias. Multiple pending rows can be returned. A pending row carries its safe question shape, public option ids, and `answer_binding`, never raw/private gate payloads or values.
2. `gjc_coordinator_submit_question_answer` requires `session_id`, `turn_id`, `question_id`, `answer_binding`, `answer`, `idempotency_key`, and `allow_mutation: true`. It re-lists/revalidates after restart and resolves through `workflow.gate_answer`, not generic `ask.answer`.

An incomplete reconciliation returns `terminal_uncertain`; stale, terminal, missing, or
ownership-mismatched rows cannot be answered. Re-list after restart; old identifiers do not
carry over. An identical retry with the same idempotency key replays the accepted result;
conflicting reuse returns `idempotency_conflict`.

This contract does not change #2549/#2551 or unattended plain-CLI behavior.

### External permission approvals

Machine SDK integrations with native SDK-only or broker-backed session hosts can explicitly enable a session-owned approval channel with
`permission.channel.set`, poll `permission.requests.list`, and submit an offered
option through `permission.respond`, including a rejection comment. The channel
reuses the existing permission gate and exposes tool input/path evidence without
requiring a persistent reverse permission provider. It does not change which tools require
approval. Local controllers can use the daemon CLI raw control/query hatch. See the
[approval contract and CLI examples](./sdk-session-cli.md#external-tool-permission-approvals)
for bounds, policy precedence, lifecycle cancellation and security requirements.

## Models and preferences

### Model catalog query (Q10)

`Q10`, `models.list/current`, `models.list`, and `models.current` are exact aliases:
each returns the same paged registry array of every model, with the current one marked.
Continue using the returned cursor until `page.complete` is true.

Each row has `provider`, `id`, `name`, `contextWindow`, `maxTokens`, `reasoning`,
`thinking`, and `current`. `currentThinkingLevel` appears only on the current
row when the live session has a thinking level. The exported DTO types are
`Q10Model`, `Q10ThinkingCapabilities`, `Q10ThinkingEffort`,
`Q10SettableThinkingLevel`, `Q10CurrentThinkingLevel`, and
`Q10ThinkingMode`, all from `@gajae-code/coding-agent/sdk`; there is no public
`/sdk/models` subpath.

```json
{
  "provider": "runtime-provider",
  "id": "reasoning-model",
  "name": "Reasoning Model",
  "contextWindow": 128000,
  "maxTokens": 8192,
  "reasoning": true,
  "thinking": {
    "validLevels": ["off", "minimal", "low", "medium", "high"],
    "minLevel": "minimal",
    "maxLevel": "high",
    "mode": "effort",
    "defaultLevel": "low"
  },
  "current": true,
  "currentThinkingLevel": "high"
}
```

- `thinking.validLevels` is always present and is the canonical, deduplicated menu that clients should render and send to `model.set`. It starts with `"off"` only when the model supports an off setting; otherwise it contains only the supported effort levels. For a non-reasoning model it is exactly `["off"]`.
- Successful reasoning rows always include `minLevel`, `maxLevel`, and `mode`; only `defaultLevel`, `defaultOff`, and raw `levels` are optional. `defaultOff: true` appears only when the model advertises Off as its default choice; `defaultLevel` is then omitted. Raw `levels` deliberately keeps its descriptor order and duplicates.
- `"inherit"` is a current-state readback value only. It never appears in `validLevels`, and `model.set` rejects it as input.

A malformed reasoning descriptor makes the query return the SDK's safe `internal` error; no
partially formed row or descriptor detail is exposed.

### Model profiles as synthetic models (`gajae-code/<profile>`)

The Q10 catalog also exposes model profiles as logical synthetic models under
the reserved provider namespace `gajae-code`, e.g. `gajae-code/codex-eco`.
Clients such as ACP model pickers can offer presets like ordinary models without
provider-specific metadata:

```json
{
  "provider": "gajae-code",
  "id": "codex-eco",
  "name": "codex-eco",
  "contextWindow": 222222,
  "maxTokens": 8888,
  "reasoning": false,
  "thinking": { "validLevels": ["off"] },
  "current": false
}
```

- `gajae-code/<profile>` is a **logical namespace, not a callable provider**. No
  API transport, credentials, or streaming route is registered for it; send the
  value back through the generic `model.set` control (or the ACP `Model`
  select) to activate the profile.
- **Availability.** Only profiles whose required and alternative providers have usable
  stored credentials, and whose default chain resolves, are listed. The active profile's
  row stays listed as the current readback even when its providers are unavailable or its
  definition is gone. An invalid `models.yml` removes every other synthetic row. [Q27](#model-profile-discovery-and-validation-q27) is the full
  profile catalog with explicit `available` status.
- **IDs.** The profile id suffix is parsed losslessly after the first namespace slash, so
  profile ids containing additional slashes or punctuation round-trip exactly.
- `contextWindow`/`maxTokens` mirror the profile's resolvable default model when
  available and otherwise fall back to the shared unknown-model constants
  (222222 / 8888); the profile's real default model remains authoritative.
- **Thinking level.** Synthetic rows are non-reasoning with `validLevels: ["off"]`. A
  `model.set` on a synthetic id accepts an absent or `off` level and forwards it as a
  session override; any other level is rejected with `invalid_input`.
- **Current state.** While a profile is active for the session, exactly
  the synthetic row carries `current: true` with `currentThinkingLevel:
  "inherit"`, and the underlying concrete row is not marked current. A persisted
  `modelProfile.default` alone (without an in-session active marker) never
  creates a synthetic current row. Selecting a concrete `provider/model` clears
  the active marker and restores concrete current semantics.
- **Scope.** `model.set` with `gajae-code/<profile>` activates the full profile in the live
  session without writing `modelProfile.default`, `modelRoles`, or
  `task.agentModelOverrides`. Persisting a profile remains an explicit TUI
  choice (`/model` → default), mirroring `gjc --mpreset <profile> --default`.
- **Errors.** Unknown or ambiguous synthetic ids fail with `invalid_input`; missing profile
  credentials fail with the existing authentication-required error.
- `gajae-code` is **reserved**: a user-defined `models.yml` provider of the same
  name disables the synthetic facade, so rows are omitted and synthetic selection
  is rejected.

### Model profile discovery and validation (Q27)

`Q27` / `models.profiles.list` pages the effective model-profile catalog owned by
the attached session. Rows are sorted by exact ID:

```json
{ "id": "codex-medium", "displayName": "codex-medium", "source": "builtin", "providerGroup": "CODEX", "providerGroupRank": 0 }
```

- `source` is `builtin` or `configured`; `configured` covers both `models.yml` and signed-registry profiles. A profile from `<agentDir>/models.yml` overrides the built-in with the same exact ID, including its display label.
- `providerGroup` names the display group, and the optional `providerGroupRank` gives its position among ranked groups.
- `available` is a boolean added by the attached host. `true` means activation preflight would accept the profile. `false` means it already knows it would refuse, for any reason: missing credentials, an unknown model, or an invalid proxy setting (a non-default role only has to exist in the catalog; bare role selectors need credentials). The field carries no reason. When the host could not read a credential state, `available` is omitted; treat that as unknown, not as missing credentials.

Profile IDs are not trimmed, case-folded, sanitized, or restricted to safe-token names;
discover the exact ID and send it unchanged. The retired aliases `codex-standard` (now
`codex-medium`) and `codex-sol61` (now `codex-pro`) are fallback-only and never shadow a
configured profile with that exact ID.

Q27 uses retained-revision, connection-bound pagination. Continue an issued cursor
to finish its stable snapshot; a fresh cursorless query observes the current
registry. The query accepts no root, path, or selector input.

An invalid or unreadable `models.yml` removes the profiles it defines; built-in and
signed-registry profiles stay listed. The query returns `model_profile_registry_error` only
when a registry error leaves no profile at all.

### Profile and model pins at session start

Broker `session.create`, `session.fork`, and `session.resume` accept two optional
selections. The full effective order is:

```
modelId pin  >  modelPreset  >  configured modelProfile.default  >  role/resume/default
```

**`modelPreset`** is a profile ID, validated before spawning against the same
`<broker.settings.agentDir>/models.yml` authority that the child receives through
`GJC_AGENT_DIR` / `GJC_CODING_AGENT_DIR`. Unknown IDs return `unknown_model_profile`, or
`model_profile_registry_error` while `models.yml` or the signed preset registry is invalid;
a listed ID is still accepted in that state. Both typed errors include bounded `details`
with `requestedProfile` where applicable, whole exact `availableProfiles` entries that fit
the detail budget, and `discoveryQuery: "models.profiles.list"`. The discovery pointer is
authoritative when the bounded error cannot include every ID.

**`modelId`** is an explicit `provider/model` pin with `gjc --model` grammar (#4707).
Coordinators resolve it against the full model registry (the CLI `--model` surface, not the
authenticated-only subset) before sending the create request, so unknown ids are rejected
before any session exists. They refresh the registry per request (offline, from the on-disk
discovery cache), so ids added or removed after an earlier pin are judged against current
contents. The broker guards only the pin's shape; the child applies it exactly like a CLI
`--model` selection. An explicit `modelId` therefore wins over `modelPreset`, the same
precedence as `gjc --mpreset <profile> --model <model>`.

The pin is a guarantee, not a preference. The child owns the registry that actually serves
requests, so it can drift from the coordinator's (a model removed, a provider disabled, an
extension that failed to register). On drift the child fails session construction before
readiness and before any profile application, disposes the partial session, and reports an
error naming the pinned selector; it never publishes success on a substituted model.

### Active provider query (Q29)

`Q29` / `providers.list/active` pages the providers currently eligible for model
selection through the same authenticated, retained-snapshot envelope as Q10. Each
row is the non-secret DTO `{ provider, connectionKind }`, where `connectionKind`
is `credential` or `credentialless`. Q10 remains the full configured catalog.

Provider IDs are returned exactly as they appear in Q10 `model.provider`: existing
mixed-case, spaced, punctuated, and long custom IDs are preserved without aliases
or normalization, so join the two by exact provider ID. Rows are deduplicated and ordered by
UTF-8 provider bytes.

A credentialed discovery-only provider appears only after fresh discovery proves
the exact model is usable. Static configured models can appear without a network
probe. The query never invokes a model, refreshes credentials, probes a remote
account, or exposes credentials, account metadata, paths, or provider responses.

Resolver failures are atomic and return
`{ "code": "internal", "message": "Unable to resolve active providers." }`,
without a page or restart metadata. An expired continuation follows the shared
cursor contract and returns `error.code: "cursor_expired"` with
`error.restartQuery: true`. Malformed cursor strings return `invalid_cursor`;
cross-query or selector mismatches return `invalid_input`.

### Scoped model and configuration preferences

Through the session Router:

- `model.roles.get` observes configured/effective task roles, and `model.role.set` sets or clears a session-owned role. Its `defaults` field exposes the global `/model` role-editor draft: role/retry selectors for `modelRoles` and `task.agentModelOverrides`, `cycleOrder`, and `compactionThreshold` (the `compaction.thresholdTokens` value).
- `model.defaults.write` atomically updates those global defaults. Role writes take `{ target, role, chain }`, where `chain` is an ordered `provider/modelId[:thinking]` array or `null` to clear. `cycleOrder` and `compactionThreshold` are optional; the threshold is in tokens, with `-1` restoring the percentage default and `0` meaning unlimited. It is durable-global only and never overwrites session, profile, or project overrides.
- `model.select` and `model.profile.select` select native session or global defaults.
- `config.write` supports session, global and project scopes. Project writes report `applied:false, application:"next-session"`; publication is not an engine reload.

Session overrides retire only while their exact ownership token remains intact, preserving
newer foreign writes. An indeterminate atomic durable write reports redacted
`durability:"unknown", application:"recovery-required"`, which means neither a definite
failure nor a successful application.

**`config.patch`** rejects the whole patch before writing any part of it when it contains:

- `modelProfile.default` or the internal `modelProfile.ownership` record. The default projection and its versioned owner must be committed together, so use the profile-selection controls;
- `session.ownership*` settings, or the notification binding fields `notifications.telegram.chatId`, `notifications.discord.{applicationId,guildId,parentChannelId}` and `notifications.slack.{workspaceId,channelId,authorizedUserId}`. Change those through `gjc config set` or the provider setup commands.

`config.patch` mutations are serialized through the same session admission
boundary as profile activation and default-model selection, so a patch racing
a synthetic `gajae-code/*` selection (or another patch) is applied in a
deterministic order and is never lost or clobbered by an activation rollback.
As with `model.set`, an external `config.patch` queues behind any in-flight prompt admission
and does not apply mid-turn.

### Fallback chains

Model-role selectors may be ordered fallback chains; see [Fallback chains](./models.md#fallback-chains) for configuration and retry-budget details. Resolution-time skips do not consume attempts. When a request-time retry advances to another eligible entry, the selected default fallback remains sticky for later prompts in that session until an explicit model selection or a chain reset changes it.

`model_fallback_switched { eventId, from, to, reason, role, scope, activeIndex, chainLength, attemptsUsed }` is the canonical session lifecycle event for every real fallback-model switch. It replaces the legacy `retry_fallback_applied` / `retry_fallback_succeeded` event names. Embedding clients can subscribe to this in-process session event; managed adapters receive only the status projections their SDK-core integration supports.

## Session observation and work

### Project progress snapshot (Q32)

`Q32` / `session.progress` returns one read-only snapshot of the session's
project progress for orchestrators that supervise GJC as a subordinate agent.
It is the same projection the human `/progress` command renders, computed once over durable
session state (goal mode, todos, the session ultragoal plan `goals.json`, active workflow
state and HUD chips, subagent lifecycle records, recorded quality-gate receipts and review
verdicts), so the two views cannot disagree. It writes nothing and never invokes a model.

ACP clients call it through `_gjc/sdk/query`; MCP (`gjc_session_query`) and
`gjc sdk session raw query` use the same query name:

```json
{ "method": "_gjc/sdk/query", "params": { "sessionId": "…", "query": "session.progress" } }
```

ACP clients also get the human view as the builtin `/progress` command, advertised in
`available_commands_update`. A prompt consisting of exactly `/progress` is answered by
rendering this query's snapshot as plain text (`end_turn`, no model turn). Like any prompt
it holds the session's prompt slot until the report is published, so a concurrent prompt
gets `conflict`; `session/cancel` ends it with `cancelled` without aborting a host turn.
`/progress` with arguments is an ordinary prompt, as in the TUI.

The response is a single-item page whose item has `schema: "gjc.project_progress.v1"`:

| Field | Meaning |
| --- | --- |
| `state` | Completion state: `complete`, `awaiting-completion`, `blocked`, `in-progress`, `not-started`, `paused`, `dropped`, or `no-tracked-work`. |
| `completion` | `basis` (`ultragoal-stories`, `todos`, `goal-status`, or `none`), `done`/`total` counted units, `percent` (`null` when `basis` is `none`), `allUnitsDone`, `complete`, and a plain-language `explanation`. |
| `execution` | `goal`, `ultragoal` (story counts plus bounded per-story status and receipt flag), and `todos` (counts plus bounded items); each is `null` when not recorded. |
| `activeWork` | `story`: the active story, else the next pending one, in Ultragoal scheduler order; `null` when nothing is schedulable. `todo`: the in-progress (or next pending) todo. `workflows`: active workflows with their phase and HUD chips, bounded, with `omittedWorkflows` counting the rest. `agents`: subagent counts, where `waiting` is queued or paused subagents. |
| `verification` | `storyReceipts` (complete stories with and without a quality-gate receipt; `null` until a story is complete) and published `reviewVerdicts`. |
| `attention` | Blockers, pending items, and notes, each with `kind`, `source` (`ultragoal`, `workflow`, `subagents`, `todos`, `goal`, `state`), a stable `ref` (story id, workflow skill, or source key) when one exists, and text. |
| `sources` | `sessionStateRead`, plus the `unreadable`, `recovered`, `discarded`, and `unresolved` source lists described below. |

**Counting rules.**

- Units count equally and open units earn no partial credit. `percent` is never 100 while a unit is open and never 0 once one is done.
- `complete` requires every counted unit done, the session goal (if any) complete, and no subagent running, queued, or paused; otherwise a finished unit set reports `awaiting-completion`.
- Blocked, review-blocked, and failed stories are never reported as the next `story`; failed stories are only retried on an explicit `--retry-failed`.
- Verification reports only recorded receipts and verdicts. Receipt freshness is not validated and no confidence score is derived.
- Subagent counts come from the session's in-memory job records and reset with the process.
- Lists are bounded (`omittedStories`, `omittedItems`, `omittedWorkflows`, `omittedAttention` report the remainder), and durable text is stripped of control characters and length-bounded.

**Source lists.** Workflows are always projected from the per-entry records
(`active/<skill>.json`); only a legacy root-only snapshot without `active_skills` keeps its
own workflow.

| List | Contains |
| --- | --- |
| `unreadable` | Durable sources (`workflow-state`, `ultragoal-plan`) that are excluded from every count. A per-entry record that exists but cannot be read or holds no usable workflow entry (for example `{}`) makes `workflow-state` unreadable; it is never treated as a deleted entry. An unreadable workflow snapshot with nothing to recover from is also listed here, never reported as "no active workflows". |
| `recovered` | Sources whose snapshot record was unreadable but whose contents were rebuilt from the authoritative per-entry records. |
| `discarded` | Sources whose readable derived snapshot still listed workflows without an active per-entry record (for example, a deactivation whose snapshot rebuild never ran). They are dropped as stale and never reported as active. |
| `unresolved` | Sources listing workflows without an active per-entry record in a snapshot that cannot be identified as legacy state or a derived snapshot. They are neither reported as active nor confirmed absent. |

A session without a progress source returns `unavailable`; input fields return
`invalid_request`.

### Composer and selected-session observations

`composer.catalog` and `composer.complete` reuse the shared command/autocomplete provider. Completion returns exact replacement text, including shared-provider file paths, and a UTF-16 cursor; display labels are sanitized separately, never substituted for insertion text. The captured cwd is not a filesystem sandbox.

`session.info({})` projects model/profile/thinking selection, context, running/compacting/retrying/settling state, tool counts, branch, token rate and creation/persistence metadata. Recorded, active and live usage remain separate with explicit provenance; provisional live counters are not billed cost. Running non-monitor job counts come only from an exact-owner trusted factory resource; missing or retired resources report unavailable, never process-global counts. Identity changes invalidate the observation service.

### Bounded frozen working-tree diffs

`diff.scopes({})` exposes only the working-tree scope. `diff.summary({scope:"working-tree"})` freezes staged, unstaged and untracked rows and returns opaque references for `diff.file({ref})`. Branch/range scopes and submodule-content traversal are not available, and dirty-submodule-only markers may be omitted.

| Limit | Value |
| --- | --- |
| Files | 100 |
| Patch | 32,000 UTF-8 bytes each |
| Response | 1 MiB |
| Command output | 4 MiB |
| Raw reads | 16 MiB |
| Deadline | 10 seconds |

Full-working-tree observations mark truncation explicitly. Admission remains owned until the actual Git/read subprocess settles, including on cancellation and service retirement.

- **Paths.** NUL-delimited status paths are validated from bounded raw bytes, including both rename endpoints. Invalid UTF-8 rows are withheld with empty bodies and never used as filesystem/Git arguments; valid replacement-character filenames and neighboring rows remain readable with independent frozen UUID refs.
- **Sensitive content.** Stored credentials are redacted before truncation; sensitive files, escaping paths and symlink bodies are withheld, and external drivers/textconv are disabled. The exact case-insensitive `secrets.json` component is sensitive; `secrets.json.txt` is not. Generic secret detection remains best effort.

Legacy Q06–Q08 use the same SDK-owned reader with a tracked-unstaged selection made before body reads. They reject incomplete snapshots with `diff_too_large` and report credential-store failures as fixed `git_failure` diagnostics. Q47 is restricted only because it is grouped with the rest of the `diff.*` family; its scope metadata reveals no paths.

### Managed user Bash and Python operators

`operator.execute({text})` accepts `!`/`!!` Bash or `$`/`$$` Python immediately and returns an exact execution ID. Doubled prefixes exclude output from main context. `operator.read({operationId,cursor?})` provides bounded output and streamed cursor deltas; snapshots advertise `controls.cancel` only while that exact operation still owns cancellable admission. `operator.cancel` uses an invocation-owned signal and stays nonterminal until the native executor actually settles; unrelated work is not cancelled.

Admitted Python completion survives identity-preserving maintenance while successor/history fences remain intact. Operators cannot be moved to the background: there is no `operator.background` operation, and `bash.background` folds only the current managed foreground tool.

### Owner-scoped activity and MCP resources

Trusted factory bindings install activity and MCP operations independently, each only when its resource exists.

- `activity.snapshot/detail` return opaque exact-generation targets and supported per-row capabilities for owned jobs, tasks and cron schedules. `activity.cancel/pause/resume/delete` invoke existing resource control paths.
- `activity.acknowledge` requires a single-use snapshot reference and its captured failure revision; changed or unseen failures cannot be cleared.
- `mcp.snapshot/suspend/resume/reconnect` use the session's exact manager/configuration generation and existing native admission/cleanup. No raw manager handle or remote configuration is accepted. `cleanup:not_certified` never certifies remote-process cleanup or publication settlement.

### Frozen-context side conversations

`btw.open`, `btw.submit`, `btw.read`, `btw.cancel` and `btw.close` own a frozen native model/context scope and completed private conversation history without adding turns to the main transcript. The stateless `btw.ask` is a separate operation.

**Redaction.** Public questions, history, final replies and streamed deltas are credential/path-redacted before retention; safe deltas may buffer unfinished sensitive tokens instead of preserving provider chunk boundaries. Two sources feed the protected values:

- *Stored credentials.* Opening snapshots storage without resolving a provider key or refreshing OAuth. Before each question admission, a fresh storage-only snapshot augments the original and prior-turn protected values, so supported credential rotations do not expose new or previously used keys. Snapshot failure rejects admission before retaining a public question or starting provider work. Reads perform neither credential lookups nor provider work.
- *The resolved key.* After the native executor's existing key resolution (including OAuth refresh or derived/non-stored keys), a trusted in-process binding adds the exact resolved key and any canonical structured-key token before any provider stream or final text can be retained publicly. This binding is never serialized or exposed as client authority. Failed or cancelled binding cannot start a provider, and actual preflight settlement remains owned by the native turn.

**Retention and settlement.** Retention is bounded to 256 chunks / 32,768 UTF-16 units with opaque cursor recovery. Exact cancellation and retirement retain admission until the actual provider iterator joins. Turns report `cleanup:"pending"|"settled"|"unknown_effect"`; uncertified cleanup reports `status:"unknown_effect"` and poisons same-identity retries across controller recreation. Identity-preserving compaction neither discards admitted completion nor clears the poison.

**Errors.** Open and submit preserve typed native `unknown_effect` and `redaction_failed` errors and explicit safe availability failures. Arbitrary dependency messages, including known-error phrases or forged code fields, stay generic `internal` failures.

## Secure-local provider authorization

Trusted local Router attachments use these operations; managed adapters cannot:

| Group | Operations |
| --- | --- |
| Status | `auth.providers.status`, `auth.status` |
| Sign-in flow | `auth.start/read/answer/cancel` |
| Keys and accounts | `auth.apiKey.store`, `auth.accounts.list/remove` |
| Import | `auth.import.discover/apply` |
| [Provider setup](./sdk-embedding.md#provider-setup-controls) | `provider.presets.list`, `provider.preset.add`, `provider.custom.add`, `provider.endpoint.get/set` |

### Authority and storage

An independent user-owned authority signs exact frames for the actual receiving connection with bounded expiry and single-use replay checks; an endpoint token is not an authority grant. Sensitive advertisement requires `secureLocalAuthorityAvailable: true`. Omitted or false authority evidence excludes these operations, while ordinary hosting remains available. Invalid and replayed grants are prohibited; a valid grant refused because the bounded replay fence is full returns `unavailable` and can be retried after live proofs expire.

Sensitive replies, including wrapped and late duplicates, never enter generic observers or replay retention. Ordinary native command-result notifications remain observable.

Authority storage retains POSIX mode/UID checks on POSIX systems. On Windows, identity-fenced native ACL checks require a protected current-process-SID-only DACL with the native trusted-owner policy (current SID or BUILTIN Administrators). A trusted shared SDK directory and each new empty temporary key are secured before secret bytes are written; an existing authority key is verified, never repaired or replaced. Missing ACL or descriptor-identity evidence fails closed without a mode-bit fallback. These local storage guarantees do not authenticate remote adapters or make same-user/privileged filesystem races safe.

### Provider status and sign-in flows

Status lists every catalog provider, including local servers that are not running. Each entry includes the provider auth catalog fields `displayName`, `category`, `methods` (`signIn`, `apiKey`, `endpoint`, `external`, `keyless`) and `desktopHidden?`. `canEnroll` requires a sign-in method and `canStoreApiKey` a key method, so providers that never read a stored key (for example `openai-codex` or `amazon-bedrock`) refuse `auth.apiKey.store`. An extension that registers sign-in under a built-in key-only id keeps enrollment.

**Prompts.** A flow prompt is `{id, message, placeholder?, allowEmpty, kind, fallback?}`. `kind` is `secret`, `email`, `code`, `url` or `text` (`secret` when the provider declares none or an unknown kind), and `fallback: true` marks the optional pasted-code alternative to a browser callback still being awaited. Only `secret` and `code` answers are treated as credentials for redaction and URL checks, so an enterprise domain or email can appear in later provider URLs.

**Provider text.** Built-in providers' prompt text, `instructions` and latest `progress` pass through with every known secret and credential answer redacted, then bounded; device-code flows pass only `Enter code: <code>`. Extension providers' prompts get the fixed label "Enter the authorization answer supplied by the provider" and no progress. A failed flow reports `errorCode` (`invalid_key`, `network`, `timeout`, `provider_rejected`, `cancelled`, `unsafe_url`, `unknown`) with one fixed `error` text per code; provider exception text never crosses. A keyless local server (`methods.keyless`) completes as `stored` even when no credential was saved.

**Slots and cancellation.** A flow retains its slot until the provider task actually settles, and cancellation is not credential rollback. Saved credentials and catalog refresh are reported separately. `providerSettled:false` can accompany a cancelled or timed-out flow: no new enrollment may take its slot until the provider task settles.

**Recovering a lost `auth.start` reply.** An application granted `auth.status` can recover the requested provider's retained session flow through `flow: {flowId,status,providerSettled}`. This is session-wide operator metadata, not an initiating-client receipt, an ownership token, or a promise that retrying `auth.start` is idempotent. It never includes URLs, challenges, prompts, answers or credentials; `auth.providers.status` remains inventory-only. Reading presentation, answering and cancelling still require their own separately granted operations. Superseding the retained flow or retiring its exact-session service invalidates the old recovery selector.

### Stored keys and accounts

`auth.apiKey.store` replaces the provider's credentials, sign-ins included. When `methods.apiKey.validates`, it first checks the key against the provider's models endpoint and fails before anything is stored:

| Code | Cause |
| --- | --- |
| `invalid_key` | HTTP 401/403, or a key the request header cannot carry, such as one with a zero-width space or another character outside Latin-1, refused without a request |
| `network` | No response |
| `timeout` | The check timed out |
| `provider_unavailable` | Any other status, such as 429 or 5xx, or a body that is not a model list |

Stores and completed sign-ins refresh that provider's models `online-if-uncached`.

`auth.accounts.list({provider})` (Q50) returns the provider's stored accounts as `[{id, kind: "api_key" | "oauth", label, active}]`. The label is an email, an organization, `API key …last4`, plain `API key` for a key shorter than 12 characters, or `Signed-in account` when no safe name is stored, never a secret.

`active: true` marks the enabled stored account requests for this session would try at the provider's current address. A disabled row, a row bound to another address, a shadowed row among several stored credentials, or every stored row beneath a runtime/config override is `active: false`. For a multi-address provider, a row is active if it is selected at any of its model destinations. This is a preview: it does not run key commands, refresh tokens, or fetch usage/ranking, so live selection can still differ. `auth.status` keeps `stored` as any enabled row in storage and `configured` as whether effective auth applies at the provider's single address.

`auth.accounts.remove({provider, accountId})` (C85) deletes that one row from the local credential store and returns `{provider, accountId, removed: true, catalogRefreshed}`.

- An account held by an auth broker is refused with `broker_managed` ("This account is managed by the credential broker; remove it on the broker host.") and nothing changes, pins included, as with `gjc accounts logout`.
- A persistent pin naming the row is cleared first. If that settings write fails the account is left intact and the request can be retried, so no pin is left pointing at a removed row.
- A numeric `id:` pin is cleared only when it was persisted for the active credential store; a pin bound to another store is kept.

### Credential import

`auth.import.discover({})` (C86) is a control, not a query, because it reads other tools' credential stores (Claude Code, Codex, Kiro CLI) and on macOS may read the Claude Code keychain entry: call it only on an explicit user action. It returns `[{id, provider, origin, label, kind, expired?}]` with no credential payload; ids are valid until the next discovery. A discovered key is not offered for a provider that never reads a stored key (a Codex `OPENAI_API_KEY` under `openai-codex`).

Discovery runs one at a time, is bounded (30 s by default), and runs outside the authorization slot, so a keychain dialog does not hold other operations busy. On timeout or close the discovery is aborted (the keychain `security` process is killed) and joined; a new discovery returns `busy` until the previous one has actually stopped.

`auth.import.apply({ids})` (C87) imports each selected credential only where its provider has none and reports `imported`, `skipped-existing`, `invalid`, `unsupported` or `failed` per id. A provider with any stored credential row, disabled ones included, is `skipped-existing`: an import never updates or replaces an existing credential, even for the same account. The credential store checks for rows in the same transaction as the insert (on a broker, in the broker's transaction), so a row another client adds first is never overwritten. An auth broker too old to make that check reports `unsupported`.

Account removal and import apply share the authorization slot and return `busy` beside an active flow or another mutation.

## Session lifecycle and attachment surfaces

Two provider-neutral SDK-core capabilities serve every adapter: `SessionLifecycleService`
changes sessions through the Broker, and `SessionRouter` attaches to live ones.

### Lifecycle service

`SessionLifecycleService` accepts an authenticated actor, an explicit operation capability,
a stable caller request key, and a typed target. It authorizes typed create, fork, resume,
close, delete, and list requests, derives one Broker idempotency key, and invokes the
canonical Broker lifecycle operation. Results never expose endpoint URLs, tokens, process
identities, cleanup paths, or raw Broker receipts.

- **Endpoint authority.** Successful create, fork, and resume results may include the credential-free `endpointGeneration` plus opaque `endpointIncarnation`. Pass both back for an [exact close](#exact-fenced-session-close) rather than deriving a replacement identity from the numeric generation.
- **Transcript precondition.** A supplied saved-session `sessionIdentity` is enforced as the transcript snapshot precondition for resume and fork.
- **`savedSession`.** For `session.list` targets that include `cwd` and `resolveSessionId`, the Broker attaches `savedSession` only after managed-scope and transcript identity validation. It retries one complete scan after a concurrent source change; a continued omission includes `savedSessionOmission` with the requested session ID and a path-free reason, never transcript contents or credentials.
- **`savedSession.recap`.** A validated exact lookup may also include a recap with `schemaVersion: 1`, `source: "model"`, `text`, `sourceEntryId`, `requestEntryId`, `model: { provider, id }`, `generatedAt`, and `entryId`. The key is omitted when there is no current recap or the file identity changes during the read; that alone never omits an otherwise valid `savedSession`. The lookup never calls a model and never writes or repairs the transcript. Consumers reject a present but malformed recap as `malformed_response`. Plain index rows and ACP listings carry no recap, and the broker index does not persist one.

### Lifecycle trust and recovery

- Paired provider identity and operation capability are checked before the Broker call.
- Retries reuse the same provider request key. Replay and at-most-once lifecycle effects apply while the Broker ledger retains that identity; eligible settled identities may be evicted oldest-first under capacity pressure.
- `terminal_uncertain` remains uncertain and is reconciled from Broker ledger, effect marker, process incarnation, endpoint/index, readiness, and exact cleanup evidence only.
- Provider transport restart reloads cursor and presentation state, while the Router reconstructs attachments from Broker state.
- Stale endpoint generations and attachments fail closed.
- Provider topic/thread/message cleanup cannot rewrite a confirmed lifecycle outcome.

There is no daemon-owned lifecycle control endpoint, provider lifecycle ledger,
notification-root scanner, or provider-created SessionId. Telegram `/session_*` commands
call the lifecycle service directly: a Telegram update or topic reservation supplies the
stable provider request identity, the Broker allocates the SessionId, and Telegram
CAS-binds the returned opaque ID to its presentation mapping.

### Router attachments

`SessionRouter` consumes the Broker `SessionIndex` and validates the exact indexed endpoint
generation. It replays from the attachment cursor, reconnects after rotation, rejects stale
leases at dispatch time, and revokes stale capabilities. An attachment exposes
`sessionId`, `generation`, `isCurrent()`, and `send()`, plus the optional opaque
`authorityId` and `connectionId` identities, the `sendMaintenance()` lease heartbeat, and
`retire()`, which revokes that attachment. None of these carries an endpoint URL or token.

### Minimal provider adapter example

```js
import { router } from "@gajae-code/coding-agent/sdk";

const sessionRouter = new router.SessionRouter({
  agentDir,
  deps: {
    onAttachment: (attachment) => provider.bind(attachment.sessionId, attachment),
    onFrame: (attachment, frame) => provider.render(attachment.sessionId, frame.body),
    onSessionRemoved: (attachment) => provider.unbind(attachment.sessionId),
  },
});

await sessionRouter.start();
const attachment = sessionRouter.attachment(sessionId);
if (!attachment) throw new Error("session attachment unavailable");
await attachment.send({ type: "reply", id: actionId, answer });
```

### Dispatch-boundary observers (managed router path)

`SessionRouter.request(sessionId, frame, expectedGeneration?, expectedAttachment?, options)`
accepts two optional synchronous observers in `options`. They are the supported
dispatch-boundary surface for transport-close-aware consumers (#4640):

- **`beforeDispatch(context)`** fires immediately before the wire write.
  Throwing (or any synchronous failure) aborts the dispatch with nothing on the
  wire, no sent record, and a retryable rejection carrying the caller's own
  error. Returning a thenable (e.g. an `async` function) is a contract
  violation: the dispatch aborts pre-send and the eventual rejection is sunk.
- **`onDispatch(context)`** fires synchronously immediately after the frame is
  handed to the socket, never before. `context.frame.id` is the exact correlated
  identity a response must carry; from this point a transport close before the
  response settles the request as `uncertain_after_send`. Observer throws and
  returned-thenable rejections are sunk; they can neither displace settlement
  nor reach the process unhandled-rejection channel.

The observer `context.frame` is a **deep-frozen, credential-redacted copy**: the
injected session endpoint `token` (and any other credential field) exists only
on the internal wire frame, and mutation attempts throw in strict mode. The raw
credential-bearing `SdkClient` is unexported (`./sdk/client` is blocked in the package
export map), so the router is the only supported path to this boundary.

### Exact fenced session close

Capture the endpoint authority from the original Router binding and pass that
same pair to the lifecycle service. The generation and incarnation are one
authority: a partial target is rejected before it reaches the Broker.

```ts
const authority = await sessionRouter.bindingAuthority(sessionId);
if (!authority) throw new Error("session endpoint authority unavailable");

const outcome = await lifecycleService.close({
  actor,
  capability: "session.close",
  requestKey: "close-captured-session",
  target: authority,
});
```

`bindingAuthority()` returns `undefined` when the Router cannot prove the
current endpoint and its incarnation. Do not reconstruct the authority from
endpoint credentials, process metadata, or a later session lookup; a
replacement may become current between capture and close.

#### Idle-only close

Pass `target: { ...authority, ifIdle: true }` (or `ifIdle: true` in the broker
`session.close` input) to close only an idle session. This is independent of the endpoint
identity fence, and ordinary close without `ifIdle` remains forced.

The runtime synchronously checks its own turn, prompt-queue, continuation, foreground bash,
side-question and owned async-job state, including side-turn credential preflight and an
in-flight session recap request, then closes prompt admission through disposal. From that
point new prompts, completion/continuation delivery, `/btw`, and IRC/background side turns
are refused. The broker runs no snapshot probes and has no signal fallback for this check.

If work is pending, the host stays running and returns `busy`, with lifecycle certainty
`retryable`; retry the identical request and key once idle. A successful idle-fenced close
uses the same identity-checked teardown path, including spawn authority cleanup after the
host exits.

#### Close outcomes

Accepted-close teardown does not depend on delivering its response: dropped or rejected
acknowledgements still lead to shutdown, while the caller receives an honest
refused/uncertain result. An already-gone managed spawn substrate settles only after the
exact generation/owner pin matches proven host exit; mismatches remain refused. Other spawn
retirement paths retain their own requirements.

| Code | Meaning | Next step |
| --- | --- | --- |
| `busy` | Definite refusal; the lifecycle ledger does not replay it terminally | Retry the identical request and key once idle |
| `endpoint_stale` | Replayed terminally. Close can report it on a post-dispatch generation recheck, including after shutdown escalation, so it is not a no-effect receipt | Re-resolve the endpoint authority and use a new request key |
| `not_found` | For an ordinary close's unindexed-target check, definite proof of no effect; a generic lifecycle `not_found` keeps unknown effect certainty | — |

The session CLI reports `busy` and an unindexed target's `not_found` as these definite
public codes, not as `operation_failed`.

### Graceful idle host release (SDK)

Use `SdkClient.releaseIdleHost` (broker operation `session.release_idle`) to
stop a live durable host without deleting its session. Unlike `session.close`
(even with `ifIdle`),
release only observes teardown after acceptance. It never escalates to SIGTERM
or SIGKILL. Do not substitute administrative close if release is unavailable.

First fence incoming work in your controller, including across restarts. Hold
new events durably and reconcile unconfirmed deliveries and authoring pointers.
The SDK cannot see those obligations. If a wake wins before dispatch, cancel
the release. Persist the exact bound target and a unique key before sending:

```ts
const target = { sessionId, endpointGeneration, endpointIncarnation };
const result = await client.releaseIdleHost(target, { idempotencyKey });
```

Use the captured `bindingAuthority()` fields, not a fresh lookup for a retry.
The broker rechecks live process and endpoint identity and requires the host
socket to advertise `session.release_idle.v1`. `supportsIdleRelease` describes
only the current socket, not every host behind a broker. An idle report alone
is insufficient: the runtime checks outstanding work and unresolved receipts,
drains receipt writes and fences prompt and job admission at checkpoint time.
Racing work can prevent release; retry work rejected at the fence only after
confirming non-admission and restoring a usable binding.

- **`outcome: "released"`** confirms teardown, not just acceptance. Save the
  returned target and `operationId`. The durable session checkpoint and stored
  reconciliation receipts remain in place; release does not acknowledge pending
  output or return a new checkpoint identifier.
- **`busy` or `close_refused`** is final for this release key. Keep the session;
  recheck ownership, activity and delivery obligations before a new attempt
  with a new key. Missing authority, `not_found` and `unknown_operation` are
  not proof of release. Leave reclamation disabled on unsupported brokers.
- **`terminal_uncertain`, timeout or lost reply**: shutdown may still finish.
  Keep the fence and save the target and `operationId` from error details when
  available. Replay the same request and key, including after restart. A replay
  can remain uncertain. Reconcile the exact generation and any successor before
  acting; never redirect a retry or infer exit from a disconnected socket.

On the next wake after confirmed release, use broker `session.resume` with the
same durable `sessionId` and a separate persisted resume key. Verify the restored
session and checkpoint, capture fresh endpoint authority and reconcile receipts
before admitting held events. Do not replay completed side effects. If resume
is refused or ambiguous, retain the saved binding and events privately;
reconcile that resume attempt rather than creating a replacement session.

### Exact generation reconciliation

Managed consumers that close or delete a session can reconcile one previously
persisted attachment generation without retaining endpoint credentials:

```ts
const proof = await sessionRouter.generationStatus(sessionId, endpointGeneration);

switch (proof.status) {
  case "current":
    // This exact generation is the current live indexed authority.
    break;
  case "retired":
    // A retained host-unregister, close, or delete event positively retired it.
    break;
  case "replaced":
    // A different live generation is current; use proof.currentGeneration.
    break;
  case "unknown":
    // Do not infer retirement or retry a possibly-applied lifecycle mutation.
    break;
}
```

`generationStatus(sessionId, endpointGeneration)` is credential-free and may be
called after `SessionLifecycleService` returns from `session.close` or
`session.delete`, and after `SessionRouter.stop()`. Its evidence contains only
`source: "session_index"`, a coherent `observedIndexSeq`, the successful
state's `evidenceIndexSeq`, and, for positive retirement, the safe terminal
event kind. It never exposes endpoint URL/token data, process IDs, locators,
private Broker responses, or lifecycle cleanup payloads.

The result is an observation of one locked index reconciliation cut:

- `current` requires the queried generation to be the current live, unambiguous
  indexed authority.
- `retired` requires a retained exact-generation `host_unregistered`,
  `session_closed`, or `session_deleted` event. Missing attachment, missing
  endpoint publication, Router shutdown, or a dead/unreachable host never imply
  retirement.
- `replaced` requires both prior observation of the queried generation and a
  strictly greater current live generation. Same-generation reconnect remains
  current; reuse, regression, or safe-integer wrap is classified as unknown.
- `unknown` is fail-closed. Reasons distinguish invalid input, unavailable or
  incomplete index reconciliation, an unobserved session/generation, ambiguous
  authority, detected generation reuse, and expired positive evidence
  (`proof_expired`). Consumers must preserve uncertain lifecycle state rather than
  treating `unknown` as retired.

#### Proof retention

Proof survives Broker, Router, and consumer process restart because it is read
from the durable session index, not Router attachment memory. Positive terminal
proof has the session-index `maxAgeMs` lifetime (30 days by default), even when a
delete tombstone is retained longer for audit; Broker audit retention is separate. Row-bound
compaction may evict a whole session sooner. After proof expiry, compaction eviction, or loss
of a complete index, `generationStatus` returns `unknown`.

#### Generation values

Every host start takes a new event generation from the agent directory's
per-session generation authority (`sdk/event-generations/`). Allocation runs
under a cross-process file lock and returns a value strictly above every
generation previously issued for the session, with the host's wall-clock start
time in milliseconds only as a floor. A session resumed by a later process
therefore never reuses an earlier host's `(generation, seq)` event coordinates,
still outranks the earlier host's retained index identity after the clock steps
backward, and two hosts started in the same millisecond never share a
generation. A host that cannot reach the authority keeps serving its local
endpoint but publishes to the session index only after the authority reserves
exactly the generation it serves.

Treat a generation as an opaque safe integer, not a counter that starts at `1`: replay
cursors and notification publication ids recorded against one generation never position or
deduplicate another generation's events.

### Same-session prompt revisions and exact-entry forks

`SessionLifecycleService.revise` uses actor-scoped request keys and Broker lifecycle authority, never direct endpoint control authority. Sibling history and session identity remain intact. Concurrent identity/history advancement, busy work and cancellation are explicitly fenced.

- **Edit.** Selects a persisted user `entryId` in the active branch and submits replacement `body` and optional validated canonical `images` through the native prompt engine; image-only edits are supported. Completed edits return the accepted replacement/assistant entry IDs. An edit whose turn starts a background job with `await:true` and stops to wait for it also returns `status:"completed"`: `assistantEntryId` is then the assistant's tool-call message, the branch ends at that call's result, and the job's result later starts its own turn on the revised branch.
- **Select.** `action:"select"` accepts only `sessionId` and an answered user `entryId`, and navigates to that retained revision's remembered continuation without provider work. It returns `selected:true, status:"selected", leafEntryId`.

`session.fork` is a separate new-session operation: omitted `sourceEntryId` copies the current branch, null forks the root, and an exact string copies inclusive ancestry through that entry.

### Exact local session views

Trusted local hosts can persist `captureSessionView(session)`, exported by the SDK, as `{ sessionId, leafEntryId }`. `leafEntryId` is an exact transcript entry or `null` for the empty root. Transcript flushing does not persist this runtime cursor; cold opening otherwise selects the latest appended entry. Persist updated views at settled mutation boundaries, not during streaming.

After independently authorizing and opening the existing transcript, call `await restoreSessionView(session, savedView)` before publishing its history. The descriptor grants no file-opening or remote-control authority. Restore preserves the transcript and session identity, bypasses navigation hooks and summarization, and never issues a provider request or selects an inferred replacement branch. It fails with a `SdkRevisionError`:

| Code | Cause |
| --- | --- |
| `resource_gone` | Missing entry or mismatched identity |
| `busy` | Unsettled work |
| `invalid_input` | Invalid descriptor |

Asynchronous context restoration is identity-fenced; failures roll back only operation-owned unchanged state and report `rollbackFailed` when rollback itself fails.

### ACP temporary sessions

ACP clients can request an in-memory conversation with `session/new` metadata
`{"_meta":{"gjc":{"ephemeral":true}}}` alongside the usual `cwd` and `mcpServers`.
First require `initialize` response `_meta.gjc.ephemeralSessions === true`. Older
ACP servers can ignore unknown metadata, so clients must not send a temporary
request to a server that does not explicitly advertise this extension.

The adapter additionally checks broker support on the same connection before
creation. Unsupported brokers or unverified custom host commands fail with
`ephemeral_unsupported`; there is no fallback to a saved session. Omitted or
false metadata creates an ordinary session, and non-boolean values are rejected.

Temporary sessions keep their transcript in memory. The creating client can continue
prompting and close the session normally. Public APIs never expose a temporary session, even
while it is attached or recovering: session lists exclude it, load and resume refuse it, and
neither `session.list` with `resolveSessionId` nor `sdk serve --session <id>` finds it. No
request field can opt into discovering or attaching one. The guarantee covers transcript
persistence only; lifecycle/index metadata, tool-created files, and provider-side logs can
still reach disk.

After a transient network or connection drop, the ACP agent that created the temporary
session may reattach using its in-process Router and attachment state, with no session.list
lookup and no wire-visible flag. If reattachment is impossible (host gone, or agent has no
in-process state), recovery fails with a typed `ephemeral_session_unrecoverable` error. It
is delivered to any waiting prompt and to idle sessions when they receive a new prompt. An
earlier transport teardown must not replace this error with `connection_closed`.

### Managed session-directory adapter guidance

SDK adapters that need to inspect saved sessions must import only the supported public surface from `@gajae-code/coding-agent/sdk`:

```ts
import {
  SESSION_DIRECTORY_API_VERSION,
  listManagedSessionCandidates,
  resolveManagedSessionScope,
} from "@gajae-code/coding-agent/sdk";

if (SESSION_DIRECTORY_API_VERSION !== 1) throw new Error("Unsupported session-directory API");
const resolved = await resolveManagedSessionScope({ cwd: process.cwd() });
if (resolved.kind === "resolved") {
  const listing = await listManagedSessionCandidates({ scope: resolved.scope });
  // Consume only listing.kind === "complete" and its owned candidates.
}
```

This is a readonly resolver/listing contract; adapters that need mutations must use the lifecycle/session APIs. Do not import `@gajae-code/coding-agent/session/internal/*` (the packaged module blocks it), derive `v2-…` names, write bindings, or implement migration/cleanup in an adapter. Treat `network_unsupported`, binding/security errors, incomplete listings, invalid candidates, and foreign candidates as non-authoritative results rather than retrying with a guessed path.

The resolver uses canonical native identity: supported POSIX and Windows local aliases can designate one scope, while UNC/network workspaces are unsupported. Scope digests are collision-resistant identifiers, not injective aliases, credentials, or authentication. The owner-only checks protect managed local storage paths but do not authenticate an adapter or make hostile concurrent filesystem races safe.

## Master mode surfaces

### Launch, scope, and peers

`gjc --master [--scope repo|pwd|global]` launches an interactive-TUI-only master session
(default scope `repo`). The master receives one bundled operating-guidance block appended
after custom system-prompt transformation and exactly one scoped, no-probe broker peer
snapshot immediately before its first accepted provider request; idle masters collect
nothing.

Snapshot rows mark other master sessions with `role: "master"` and name each child's
spawning master with `spawnedBy: { masterSessionId, self }`, so two masters in one scope can
tell their own children (`self: true`) from each other's. `self` is an advisory display hint
and grants no permission; nothing checks it before a lifecycle request.

A row that does not come from the state root the spawned child registered in (an ambiguous
session id, or the same id opened or resumed elsewhere) carries no `spawnedBy`. The Broker
records that state root as a canonical (symlink-resolved) path when the child registers, so
retargeting a symlinked state root later does not move the owner to another directory; a
spawn recorded without that canonical root names no row.

### Spawning children

Master orchestration is broker-routed and best effort: scoped discovery via `gjc sdk search`
(result-level scope envelopes, exact worktree/cwd identity, no scope fallback) and
task-seeded children via the local-only `gjc sdk spawn` (see the
[SDK session CLI](./sdk-session-cli.md)).

The broker is the sole authority for master-created lifecycle: an opaque idempotency
identity serializes each spawn behind a durable create-or-join claim, seed delivery is
Q26-correlated (never blindly re-sent), close mutates only an exactly re-proven substrate,
and orphaned children converge through ordinary close after `sdk.masterOrphanGraceMs` (default `120_000`). Task
text and master capability are transient dispatch inputs and never persist in any durable
store, log, or output.

### Supervised launches and private child bindings

Supervised managed tmux launches (Broker-spawned sessions and interactive root `gjc --tmux`
launches, on macOS and Linux) publish a private (`0600` file in a `0700` lifecycle root)
child binding before the supervised child starts. Windows cannot run them; see
[Windows](#headless-substrate-on-windows). Launches that do not run the supervisor, such as `gjc session create` without a launch specification, start `gjc`
directly and receive neither a binding nor exact CLI admission.

#### Where the binding lives

The derived state path of a supervised launch is named through its canonical trusted anchor
(the workspace, or its `.gjc` when present), so a workspace, an in-repository `.worktrees`
bucket or a `.gjc` reached through a symlink passes the no-follow verification of the
private lifecycle root.

The `_session-*` tail below `.gjc` stays lexical, so a link inside managed storage is still
refused (`gjc_tmux_managed_storage_unsafe` or `managed_owner_storage_unsafe`); an
operator-pinned `GJC_COORDINATOR_SESSION_STATE_FILE` is used as given (after the usual
trimming of the environment value) and never lexically normalized, because a `..` after a
symlink resolves elsewhere than its lexical form.

A supervised root launch refuses a pin whose directory is not absolute, contains `..`, or
ends in whitespace (`gjc_tmux_state_file_pin_unsafe`), because its supervisor would reject
that directory or read it trimmed as another one. The refusal comes before any tmux
lifecycle storage, coordinator bootstrap directory or tmux session is created.

A Broker-redacted launch, and every macOS launch, publishes an opaque binding that carries
neither the launch command nor a command digest, so prompts and flags such as `--api-key`
never reach disk there; an ordinary Linux launch publishes a recoverable binding with its
exact command and digest, which only Linux owner-loss recovery uses.

#### Launch arguments

The supervisor receives the child argv as its own arguments
(`--internal-managed-owner-supervisor -- <argv...>`), shell quoted once in the pane command
and never re-encoded, and accepts any argv with a nonempty executable; empty later arguments
of a root `gjc --tmux` launch are passed through (a Broker launch spec still requires
nonempty arguments).

Because the argv is not re-encoded, an argument that fit tmux's pane command limit (about 16
KiB, `command too long`) before supervision still fits. JSON escaping can still expand a
Linux recoverable binding (a control character becomes six bytes), so a Linux launch whose
serialized argv exceeds 63 KiB is refused with `managed_owner_command_too_large` before any
tmux session exists, rather than failing in the supervisor; pass such input through a file.

#### Reading the binding

The CLI validates its exact session, generation, run, incarnation and child token through
`readOwnerOnlyFile`, a bounded native read (at most 64 KiB) that keeps the acquired
descriptor authority for the whole read, reads the bytes twice, and fails on any link,
ownership, mode, ACL, size, or metadata change.

Launcher and supervisor publish sibling evidence in the same private lifecycle root, so a
read whose metadata changed mid-window (`metadata_changed`) is re-acquired from scratch a
bounded number of times; identity, link-count, ownership and ACL failures are never retried.
There is no pathname fallback.

#### Interactive root launches

Interactive `gjc --tmux` root launches on Linux and Darwin both exec the managed owner
supervisor as the tmux pane process, so ordinary root sessions and Broker-spawned sessions
share the same close path. Because the pane process must be that exact supervisor, these
launches do not wrap it in the `tmux-exit.json` exit-marker shell; other platforms keep the
marker.

On macOS the pane command unsets `MallocStackLogging` and `MallocStackLoggingNoCompact`, and
a source-mode launch runs Bun with `--no-env-file` (as a compiled binary already does), so
neither the tmux server environment nor a cwd `.env` can make the CLI malloc guard re-exec
the supervisor below the pane PID.

### Crash-recovery authority

Opaque bindings never grant crash-recovery authority. Recoverable predecessor bindings and
SIGABRT receipts remain a separate Linux-only capability backed by recovery-fs; stale
binding schemas are rejected rather than migrated.

Off Linux, a child binding without any receipt is ordinary history once its exact supervisor
and every process admitted through it have positively exited, so relaunching the same pinned
session then starts fresh; any receipt there still fails closed as unavailable recovery
evidence.

### Generation fencing and child admission

Every owner generation publication (a pinned relaunch, `gjc session create` from a pinned
shell, a harness launch, or a raw `publish_generation` request) checks its predecessor
inside the same generation lock that publishes the replacement; callers cannot publish
around the check.

A supervised child whose generation is already published is admitted only while that
generation is still current, read under that lock; a child whose generation a relaunch
replaced first (for example because its supervisor had not yet published the binding the
relaunch would have found) is blocked with `owner_generation_stale`, and an unreadable
current generation blocks it with `owner_generation_unverifiable`. So a relaunch either sees
the live predecessor's binding and refuses, or the predecessor's child never runs.

On Linux a child whose generation is not yet published is admitted; its launcher's own
publication then fails against any replacement and removes the session. Off Linux that
cleanup is not relied on, because the launcher may have died: the launcher passes the
generation baseline it captured before creating the session
(`GJC_MANAGED_OWNER_LAUNCH_BASELINE`), and a child of a generation not yet published is
admitted only while that baseline is still current, read under the lock; otherwise it is
blocked with `owner_generation_stale`, and without the baseline with
`owner_generation_unverifiable`.

Before any publication has created the session's lock database, only an absent baseline is
admitted, without the lock; a publisher that runs later scans after taking the lock and
finds the child's record.

Admission denial does not depend on being able to save a diagnostic. Unsafe or unavailable
storage never receives a fallback pathname write: the child stays blocked with exit 75, and
when the durable handoff cannot be persisted through retained private authority (always the
case off Linux) it writes the bounded `managed_owner_admission_blocked:
handoff_not_persisted` diagnostic.

#### Updating installations

Source installations must rebuild the native addon (`bun run build:native`) when updating
this admission boundary; the native loader rejects any candidate addon, including a retained
same-version variant, that lacks `readOwnerOnlyFile` and moves on to the next compatible
one; compiled installations need a matching CLI/native build.

Editing source or replacing files does not update a running Broker; verify a fresh isolated
runtime before a separately controlled Broker replacement.

### Cooperative shutdown on macOS

Darwin has no identity-bound signal API for an external process, so managed shutdown there
uses the existing generation-fenced owner intent instead of signaling a reconstructed
supervisor PID. `forceCloseGjcTmuxSession` proves the pinned supervisor, its child binding
and the tmux session metadata, then publishes the intent no-replace while holding the
generation lock that the supervisor also takes.

#### Finding the supervisor's binding

The binding is found through the generation's own supervisor index
(`supervisor-<generation>.json`, published by that supervisor after its binding), never by
scanning the lifecycle root, so history that a reused pinned session leaves from earlier
generations never limits a close. A close that arrives before the supervisor has published
its binding waits inside the same close deadline only while that exact supervisor stays
live; an untrusted, ambiguous, or still-unavailable binding fails closed.

A binding's `created_at` is never compared with the current wall clock, so a backward clock
step does not block a close, and the close deadline itself runs on monotonic time: the
verdict wait accepts a verdict only if its reads completed inside that deadline, and a
forward clock step during the child's cleanup does not reject a verdict accepted that way.

#### Child signal handlers and causes

Before its CLI starts, an admitted Darwin child installs a handler for the cooperative
signal (SIGUSR2) and recorders for SIGTERM, SIGHUP and SIGINT, then publishes
`cooperative-ready-<generation>.json` naming its pid and child token. Whichever of these
signals the child handles first creates `shutdown-cause-<generation>.json` exclusively:
`cooperative` for SIGUSR2, which then starts the ordinary SIGTERM shutdown, or `signal` for
any other. A cooperative signal that arrives after another cause records nothing and starts
no second shutdown.

A child whose shutdown already began before the installer ran (its postmortem cleanup
started) publishes no readiness and is never relayed to.

#### Relaying the intent

The supervisor polls for the published intent, validates it against its own binding, generation and
server key, relays only to a child whose readiness record names that exact child, and relays
in two durable phases under the generation lock: it publishes a pending record for that exact intent
(`relay-<generation>.pending.json`), samples the relay instant, rechecks the intent's
deadline on that instant, relays SIGUSR2 exactly once through its original child spawn
handle (by signal number: Bun's `Subprocess.kill` resolves signal names with Linux numbers),
and only after the signal was actually sent publishes the confirmed relay record
(`relay-<generation>.json`, stamped with that instant) and removes the pending record.

A declined, expired or unverifiable attempt renames the pending record to an `.unsent` name
instead.

#### When a close succeeds

A close succeeds only when the pinned supervisor has exited, the terminal verdict matching
the published intent exists, and the supervisor's reconciliation of the child's exit
(`supervised-exit-<generation>.json`) explains it: the child recorded the relay as its first
cause and ended through its own exit with 0 or 143, or through SIGTERM. Publication alone, a
timeout, an exit without a verdict, a verdict while the supervisor is still alive, or an
unexplained child exit (`owner_term_child_exit_unexplained`; the supervisor publishes the
generation's `unexpected_owner_loss` incident before the exit record) is not success, and
guarded session cleanup is skipped.

A verdict the child published before such an exit stays immutable history but never
completes the close. The child's runtime-state marker is its own signed report at the moment
it wrote it, and the supervisor cannot re-sign it: a child that persisted `completed` and
then died keeps that marker, so the failed close, the incident and the `supervised-exit`
record are the reconciled outcome.

#### Classifying a terminal

A plain OS SIGTERM to the supervisor still stops its child but never claims an operator
verdict: on Darwin, and on any generation with a supervisor index, a terminal is classified
as an operator shutdown only when the confirmed relay record names the pending intent, the
intent was still valid at the relay instant, the terminal was observed at or after that
instant, and the indexed child recorded the relay as its first termination cause. An
unrelated signal observed before the relay is therefore recorded as owner loss, whichever
observer (supervisor or child sidecar) publishes first, while a child that handles a timely
relay late still completes.

A child observer that finds the generation lock held while a relay is pending or its
confirmed record is being flushed waits up to 3 seconds for it instead of ending with
`owner_verdict_unavailable`. That wait stays inside the child's postmortem cleanup deadline,
and only the child holds the key that signs its runtime marker, so a relay whose persistence
outlasts the wait leaves the recoverable `owner_verdict_unavailable` marker even if the
close later succeeds.

#### Relaunching a pinned session

A pinned relaunch is refused with `managed_owner_predecessor_live` while a supervisor of the
session, or any process admitted through one of its bindings, is still live.

A supervisor killed after admission leaves no SIGABRT receipt and never reconciles its
child, so each admitted process first publishes an owner-only
`admitted-<token>-<pid>-<incarnation digest>.json` record of its exact pid and start time,
before its generation fence. The fence and the relaunch's predecessor check run under the
same generation lock: the relaunch either finds the record and requires that exact process
to be gone (a reused pid is a different process), or replaces the generation first and the
fence refuses the child with `owner_generation_stale`.

A child that cannot publish its record is refused with `admitted_child_record_unavailable`,
an unobservable admitted process fails the relaunch with
`managed_owner_replacement_evidence_unavailable`, and a record that does not match its name
or binding fails it with `managed_owner_replacement_evidence_untrusted`.

The check covers every binding in the session's lifecycle root except the publishing
launch's own, not only the current generation's: a launch that crashed after creating its
session but before publishing leaves a generation that never became current, and its owner
may still be live. A child of such a generation whose binding appears only after a relaunch
published is refused at its fence, because its launch baseline is no longer current.

#### Races between closer, supervisor, and child

The closer holds a per-generation closer lock (`closer-<generation>.sqlite`) from before its
intent is visible until it stops waiting. The supervisor checks that lock before publishing
its pending record and again immediately before signaling, so no relay is newly authorized
after the closer gave up, exited or crashed, whatever the wall clock says. A relay that had
already passed that final check when the supervisor was suspended can still complete; its
pending record then marks the delivery as uncertain.

The child sidecar captures the intent's dispatch synchronously when its postmortem begins,
and only if a relay record for that intent is already visible, so a SIGTERM whose postmortem
began before the relay is never attributed to it. A SIGTERM that arrives after the pending
record is published but before delivery wins the exclusive cause record, so it is not
attributed either.

The supervisor never relays to a child the OS already reports terminated but not yet reaped.
When the child publishes no verdict of its own, the supervisor's fallback observation claims
the relayed intent only if the child ended through its own exit or the default SIGTERM
action; any other fatal signal, such as SIGABRT, is published with its actual termination as
`unexpected_owner_loss`.

Signals carry no sender identity, so the remaining limit is the order in which the runtime
dispatches two signals that are pending at the same time: the one handled first is the
cause.

#### Expired and undelivered intents

A supervisor that is stopped or stalled past the intent's deadline, before or during
publication, refuses the expired intent and never relays it. A close that times out or sees
a mismatched verdict retires its own intent at once, under the generation lock, when it has
neither a pending or confirmed relay record nor a verdict. Otherwise the next close, under
the same generation lock, retires such an intent once expired (renamed to
`intent-<generation>.<intent_id>.undelivered`) when it is expired and has neither a pending
or confirmed relay record nor a verdict, and then publishes a fresh intent, so retries are
not blocked by `owner_intent_replay`.

A delivered intent stays permanent replay history for its generation. A pending record left
without confirmation (for example a supervisor crash between publication and signal), a
verdict, or unreadable relay evidence is uncertain evidence: it never classifies a SIGTERM
as an operator shutdown, and it keeps the intent in place, so cooperative closes of that
generation keep failing with `owner_intent_replay` until the owner exits. Linux keeps its
kernel-signaled owner path.

### Closing spawned headless children

Closing a spawned headless child first sends `session.close` to the exact
registration-pinned host endpoint, authorized by the Broker lifecycle marker the host was
launched with and carries in its own index row, then waits up to the host cleanup deadline
(5 s, on monotonic time) for that exact process to exit. Only a refused, unreachable or
still-running host is closed through the substrate escalation (SIGTERM, then SIGKILL;
`TerminateProcess` on Windows). The close is proven by the exact process being gone, so a
child that already exited (for example after a lost acknowledgement) closes without any
signal, and an identity that is no longer re-proven is never asked or signaled.

### Headless substrate on Windows

Windows has no owner-only reader for the private child binding, so a managed tmux/psmux
child cannot pass owner admission there. Broker `session.spawn` (including custom trusted
hosts) therefore selects the identity-fenced headless substrate on Windows before any
multiplexer probe.

Direct managed tmux/psmux launches are rejected before supervisor or session allocation and
lifecycle-state writes, with the bounded reason
`gjc_tmux_managed_launch_platform_unsupported:win32`. This guard is defense in depth: Broker
spawns never reach it, and a rejected managed launch is never retried as headless. Ordinary
unmanaged Windows launches are unaffected.

The headless proof file is flushed and exclusively created, and each row of the spawn
authority journal, which every fresh spawn appends to before launch, is flushed. Windows
offers no directory-entry flush, so only that step is skipped, as in lifecycle storage.

### Substrate and host identity

Substrate supervisor identity and registered SDK-host identity are distinct proofs. Before
publishing the lifecycle marker, the Broker resolves the actual host under the original
readiness deadline: the headless process itself, or the positively verified direct child of
the pinned managed supervisor. Registration must match that host's pid and incarnation and
the lifecycle request marker. The supervisor proof remains separate cleanup authority; an
empty process observation is not proof of absence, and ambiguous or replaced children are
not adopted. A generic registration uncertainty is not permission to retry seed delivery or
discard the Broker claim.

The Broker selects a managed multiplexer only where that host can be resolved: macOS and
Linux tmux.

An owner that cannot be resolved fails as `lifecycle_owner_unresolved` once the substrate
release is proven, and stays `terminal_uncertain` while it is not. A substrate that exits on
its own while its exact close runs (a host that gave up at its readiness cutoff) counts as
released once its exact proof reports it gone; a live or replaced substrate does not.

## Managed notification adapters

GJC ships managed SDK adapters for Telegram, Discord, and Slack. Each provider daemon
supervises one provider transport and its presentation: transport leases, cursors, rate
limits, threads/topics/messages, presentation journals, and delivery receipts. It works
through the [Router attachments](#router-attachments) and
[lifecycle service](#lifecycle-service) described above, changes nothing in the wire
protocol, and exposes no remote shell. A provider restart never creates, resumes, closes, or
mutates a GJC session by itself.

### Setup, status, and settings

The recommended interactive path is `/settings` → **Notifications**. It owns
setup, health, test, recovery, reconnect, local enablement, and Telegram
removal without exposing stored credentials.
`gjc notify setup` remains the authoritative CLI fallback for headless and
automated environments.

- [Telegram notification onboarding](./telegram-onboarding.md) documents
  `gjc notify setup` and private-chat pairing.
- [Discord notification onboarding](./discord-onboarding.md) documents
  `gjc notify setup discord`, required configuration, thread lifecycle, and
  least-privilege permissions.
- [Slack notification onboarding](./slack-onboarding.md) documents
  `gjc notify setup slack`, Socket Mode configuration, immediate envelope ack,
  and thread lifecycle.

| Command | What it does |
| --- | --- |
| `gjc notify status` | Reports provider completeness, repair/quarantine state, desired intent, effective enablement, and masked tokens. Destination identifiers remain visible and may be sensitive |
| `gjc notify health --provider <provider> --probe` | Performs a provider-owned REST diagnostic, even when complete credentials are intentionally inactive |
| `gjc notify test --provider <provider>` | Tests delivery; additionally requires effective enablement and runtime readiness |

The Discord and Slack setup commands are non-interactive and require their documented
identifier and token flags.

Notification credentials and `notifications.*` settings are global-only.
Project notification keys are
ignored and runtime notification overrides are rejected. Telegram pairing
revalidates the complete bot-token/chat identity immediately before polling and
again before activation. A foreign or unknown owner is never killed, reloaded, or taken over;
setup fails closed without saving or exposing the raw token.

Configuration completeness, provider-local quarantine, durable desired intent, effective enablement, runtime readiness, and delivery outcomes are separate contracts:

- The global `notifications.enabled` master never erases provider credentials or desired flags.
- `/settings` edits secrets through explicit `keep`, `replace`, or `remove` actions and commits only the selected provider in one CAS batch. An observer or activation failure after the commit is reported as such; the durable save stands.
- Malformed provider-local values are quarantined for explicit repair while safe sibling providers remain usable; malformed global notification structure remains fail-closed.
- `GJC_NOTIFICATIONS=0` suppresses automatic managed delivery at startup. Asks, turn content, and idle markers stay out of managed delivery unless you explicitly opt in with [`/notify on`](#local-notify) in that session. `GJC_NOTIFY=off` (`0` or `false`) disables the process's notification controls entirely.
- A session created or resumed through the SDK lifecycle inherits either setting from the broker. Authenticated SDK clients still receive the identity header live and in replay. Telegram, Slack and Discord daemons skip opted-out sessions, so they do not open topics or conversations for them. Explicit consent applies only to the current transcript, not a copy with the same session ID.

### Local `/notify`

Inside a GJC session, `/notify` controls the current session only:

- `/notify status` reports enabled/disabled state, daemon observation when known,
  and redaction state without printing secrets;
- `/notify off` disables the current session's notification endpoint and removes
  its discovery record without mutating global Settings;
- `/notify on` overrides `GJC_NOTIFICATIONS=0` for the current session only. It
  still requires an eligible session and an effective provider or explicit
  environment opt-in. It cannot override `GJC_NOTIFY=off`.

### Redaction

`notifications.redact` strips sensitive content before remote delivery. With it enabled:

- **Asks are exempt.** The human must read and answer them remotely, so their `question` and `options` are always sent unredacted.
- `idle` summaries are removed.
- Streamed content frames (`turn_stream`, `context_update`, `image_attachment`, `file_attachment`, `reasoning_summary`, `tool_activity`) are suppressed at their emit sites and in event replay.
- The content-free `awaiting_input` notice is still delivered.

With redaction disabled, all content is delivered unchanged.

### Managed Telegram daemon (bundled reference client)

The managed Telegram client owns the single `getUpdates` poller and Telegram topic state.

For Telegram forum topics, the daemon deletes the presentation topic through
`deleteForumTopic` (falling back to `closeForumTopic` when deletion is unavailable)
when `SessionRouter` retires the current attachment or when the daemon confirms
that no eligible local session still owns the topic. A resumed session creates or
rebinds a fresh current-generation topic before sending again. Topic cleanup is
best-effort.

#### Singleton poller and trust model

Telegram `getUpdates` allows only one active long-poll owner per bot token. The
managed daemon enforces **one bot token = one getUpdates poller** with a local
lock/state file under the agent directory. New sessions attach to the existing
fresh daemon owner instead of starting another poller, preventing Telegram 409
conflicts.

The trust model is intentionally strict:

- setup pairs exactly one private Telegram chat;
- runtime accepts updates and commands only from that paired chat id;
- groups, supergroups, channels, and unpaired users never receive session names,
  action ids, pending status, or configuration hints;
- daemon state stores a token fingerprint, not the raw bot token.

#### Routing in private-chat topics

The paired private chat prefers one Telegram topic per eligible session (Threaded Mode),
however the session was started. The daemon tags messages by session, stores compact
callback aliases for inline buttons, and routes replies back to the exact session/action.
When the bot owner enables Threaded Mode in @BotFather, the daemon creates topics once its
topic registry is loaded; a forum-enabled supergroup is not required. GJC cannot enable
Threaded Mode through the Bot API; setup only verifies the capability and guides the manual
BotFather toggle.

Supported reply paths:

- tap an inline button on an ask notification;
- use Telegram's reply on an ask message and type the answer, with or without topics;
- reply inside the session's thread/topic (replies are thread-native; the
  topic identifies the session, so no session tag is needed). This replaces the removed
  `/answer <session-tag> <answer>` command.

In threaded mode the user can also adjust per-session behaviour with in-thread
config commands: `/verbose` (per-tool-turn assistant text), `/lean` (settled
assistant answer at idle plus immediate ask lead-ins; the default),
`/verbosity <lean|verbose>`, and `/redact <on|off>`.

Unknown, expired, or restart-unvalidated callback aliases fail closed: the daemon
sends guidance and does not guess a target session or action.

#### Flat fallback without topics

If BotFather's per-bot **Bot Settings** menu does not show **Threads Settings**
or **Threaded Mode**, the supported fallback is the normal private-chat pairing.
Setup can be saved as `threaded=unverified`/`threaded=unknown`, and the daemon
still tries topics when Telegram allows them. When `createForumTopic` is refused,
the daemon routes the notification to the normal (flat) paired private chat and posts a
one-time nudge: `Flat Telegram private chat
supports outbound notifications and inline ask buttons only. Enable Threaded Mode
in @BotFather > Bot Settings > Threads Settings for free-text replies and session
commands.` Pairing is private-only, so flat delivery stays within the user's own
private DM.

The nudge text is outdated: the flat chat accepts more than inline buttons.
Answer an ask with its buttons, or use Telegram's reply on the
ask message and type the answer. `/session_*`, `/rich`, and `/toolactivity` commands
also work there. Prompts and per-session commands such as `/verbose`, `/lean`,
`/verbosity`, and `/redact` require Threaded Mode/topic routing; enable it in
@BotFather > Bot Settings > Threads Settings.
Do not pair a group, supergroup, or channel to work around a missing BotFather
menu; the bundled setup flow is
private-chat only, and non-private chat ids remain fail-closed to avoid session
data leaks.

Because the flat private chat has no per-session topic, flat idle markers carry
a short session tag (`🟢 Agent idle · <tag>`, last six characters of the session
id) so concurrent sessions stay distinguishable. The tag never appears on asks
or in threaded/topic delivery.

#### Phone test guide (create / close / resume from Telegram)

End-to-end manual check once `gjc notify setup` has paired your private chat:

1. Start or reload the Telegram provider supervisor.
2. Send `/session_create path <repo-dir>`, `/session_create worktree <repo>
   <branch>`, or `/session_create dir <newdir>`. The SDK lifecycle service submits
   one canonical Broker create request; the bot reports the credential-free
   outcome.
3. `/session_recent` lists verified recent managed sessions, marks whether each
   session is connected or only saved, and includes a resume command for saved
   sessions.
4. `/session_close <sessionId>` asks Broker lifecycle to close the exact managed
   session and preserves history. Inside that session's Telegram topic, omit the
   ID and use `/session_close`.
5. `/session_resume <sessionId|prefix>` resolves verified managed history,
   reattaches a live session or performs canonical Broker resume, and refuses
   ambiguous prefixes. Inside an existing session topic, including an inactive
   topic left by a stopped session, omit the ID and use `/session_resume`.

Duplicate Telegram updates and replayed topic reservations reuse their original request
identity; they never allocate or spawn a second session.

### Discord and Slack setup

Discord and Slack use the same internal notification events and reply protocol as
Telegram. Store runtime credentials only in local GJC settings or environment, and supply
them through an approved local mechanism. Never put bot tokens, webhook URLs, transcripts,
prompts, host paths, or raw logs into docs, examples, tests, committed files, shell history,
logs, chat, issues, or PR comments.

Configuration keys:

```yaml
notifications:
  enabled: true
  discord:
    botToken: "<local Discord bot token>"
    applicationId: "<Discord application id>"
    guildId: "<Discord guild id>"
    parentChannelId: "<Discord parent channel id>"
  slack:
    botToken: "<local Slack bot token>"
    appToken: "<local Slack app-level token>"
    workspaceId: "<Slack workspace id>"
    channelId: "<Slack channel id>"
    authorizedUserId: "<Slack user id authorized for inbound replies and commands>"
  redact: true
```

The bundled adapters intentionally render public-safe message bodies and return
route metadata only for pending internal actions. They do not own polling,
session scans, daemon locks, rate limits, or SDK lifecycle. Production transport
senders should consume the adapter payloads and keep all credential-bearing HTTP
or gateway details outside logged payloads.

## Compatibility and migration

### Rust and N-API compatibility

The Rust `ActionNeeded`, `ServerMessage`, and `register_ask` APIs remain
legacy-compatible and uncorrelated. Correlation is available through additive
Rust workflow-frame decoding/current-reader APIs and the workflow registration
path; consumers that need correlation must opt in explicitly. N-API likewise
retains `registerAsk`, and adds `registerWorkflowGateAsk` for a correlated wire
frame plus `registerArbitratedAsk` and `retireIfUnclaimed` for in-process
presentation arbitration. The arbitration lease and all claim/receipt/epoch
state remain private: these APIs do not create a public authority value.

### Runtime and native addon release pairing

The `@gajae-code/coding-agent` runtime and `@gajae-code/natives` native addon ship from the same source release at exact matching package versions. The native loader requires the matching version sentinel; mixed native/runtime versions are unsupported and must not claim SDK compatibility.

### Migration from removed external transports

The retired `--mode rpc`, `rpc-ui` and `bridge` transports have no replacement
wire client. The `gjc sdk serve` relay remains discoverable CLI tooling, not an external SDK
attachment API. Choose a replacement from the
[external attachment policy](#external-attachment-policy).
