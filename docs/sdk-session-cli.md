# SDK session CLI

`gjc sdk session` is the broker-bound command family for operating live GJC SDK
sessions from the terminal. It replaces the removed `gjc daemon session` route.

The command family has seven semantic verbs — `list`, `inspect`,
`send`, `status`, `tail`, `close`, and `retire` — plus the explicit `raw` hatch that dispatches one
SDK operation as `control`, `query`, or `global`.

The session CLI is advisory tooling over the SDK: every semantic verb resolves
sessions through the SDK broker, and output is rendered through a versioned,
credential-free DTO. Endpoint credentials are never printed.

for hosted child sessions owned by an ordinary interactive, print or ACP parent,
use the `subsession` tool inside that parent and observe the child from another
terminal with `gjc attach <sessionId>`. Generated attach commands include
`--agent-dir <dir>` when the parent uses a custom agent directory so attach
selects the same broker. `gjc attach` is observer-only by default
and never takes or transfers the owner's writer claim; `gjc sdk session send`
and the master-only `gjc sdk spawn` control plane remain separate SDK operations.

## Read-only model preflight

`gjc sdk model resolve [selector] [--profile <name>] --json` resolves models without
creating a session, opening credentials, refreshing tokens, contacting a broker or
provider, or writing GJC state. Use `--agent-dir <dir>` and `--cwd <dir>` to select
the same registry and scoped settings as session startup.

Like `session.create`'s separate `modelId` and `modelPreset` inputs, the positional
selector and `--profile` are separate: an explicit selector overrides the profile
default. Profile names and bindings use the shared startup helpers. Only profile
defaults enable startup's preset-equivalent alias lookup before fuzzy matching.
No `preset:<name>` selector syntax is introduced.

Successful JSON has `schema: "gjc.sdk.model-resolve"`, `version: 1`, `ok: true` and
`cache_status: "available" | "unavailable"`. A `status: "resolved"` result includes
`provider`, `model`, `canonical`, optional `thinking_level` and `profile`, and
`fuzzy`, `multiple`, and `candidates` (provider/model pairs). Fuzzy or multiple
matches preserve the session resolver's deterministic selection, not an ambiguity
error. `resolved` confirms a semantic match, **not** readiness to send a turn.
Check `availability` separately:

- `provider_not_configured`: the matched provider is disabled in `disabledProviders`
  or not registered in the static registry. Enable or configure it before use.
- `auth_unknown`: preflight cannot establish credential eligibility. Validate through
  normal session startup. This applies even without a local auth database: an empty
  in-memory store is not proof of missing credentials. No `auth_missing` result is
  emitted without authoritative evidence of absence.

Unknown selectors fail with exit 1 and the ordinary `gjc.command-error` version 1
envelope (`error.code: "unknown_selector"`) only when the cache source is available
and no opaque auth source is present. With an auth database or configured broker,
even a readable cache can omit models discovered under different credentials,
so a miss returns `unverified` even for a provider-qualified selector.
Unknown profiles similarly use `unknown_profile` only with complete readable
registry/cache evidence. Both failures include `cache_status`. Missing, active,
invalid or unreadable cache evidence instead returns exit 0, `status: "unverified"`
and an actionable `message`; this is **not** confirmation that the selector is valid.
Invalid registries, credential-dependent profile fallback chains, and unqualified
profile defaults whose equivalent provider choice depends on credentials also
return `unverified`. A single unqualified default with one semantic candidate can
resolve. When several candidates remain, `profile_depends_on_credential_eligibility`
identifies the ambiguity even on a fresh HOME: startup filters by eligibility before
matching. The same reason applies when a configured proxy could rewrite a built-in
or registry profile default, even a qualified one, in fallback or always mode.
User profiles bypass proxy routing. Supply an explicit provider/model selector
for semantic-only preflight.
Usage errors exit 2.

For `unverified` results, branch on `reason`, not the human-readable `message`:

- `registry_error` indicates a failed registry load; `unknown_profile_provider`,
  `missing_profile_default` and `profile_default_chain` identify profile prerequisites.
- `model_cache_unavailable` means the cache could not establish a miss;
  `incomplete_model_catalog` means discovery or credentials may add models.
- `image_only_model` identifies an image model requested for chat.
- `cancelled` distinguishes interruption from `prerequisites_unavailable` (other read failures).

Canonical/alias ranking can itself depend on stored API-key versus OAuth provenance.
When several provider candidates exist and an auth database or remote broker is
configured, the command reports `status: "unverified"`,
`reason: "ranking_depends_on_credential_provenance"`, `availability: "auth_unknown"`,
and the candidates. It checks
only auth-store path existence and broker configuration; it never opens the store
or calls the broker. Qualified selectors remain semantically resolvable. A fresh
HOME without an auth source uses the same deterministic resolver as session startup.
Read-only credential provenance snapshots remain a subsequent slice.

The cache uses two bounded reads (at most 32 MiB each) and a private in-memory
SQLite snapshot; source WAL/SHM/journals are never opened or changed. SIGINT/SIGTERM
cancel the read-only operation. When running from TypeScript source rather than
the shipped executable, set `BUN_RUNTIME_TRANSPILER_CACHE_PATH=0` to disable Bun's
own transpilation cache writes independently of GJC.

```sh
gjc sdk model resolve openai/gpt-4o --json
gjc sdk model resolve --profile codex-eco --agent-dir ~/.gjc/agent --json
gjc sdk model resolve openai/gpt-4o --profile codex-eco --json
```

The same sessionless operation is exported from `@gajae-code/coding-agent/sdk`
(and the package root) as `resolveModelSelectorPreflight(input)` with
`MODEL_SELECTOR_PREFLIGHT_API_VERSION`. Pass `selector`, `profile`, `agentDir`,
`cwd`, and an optional `AbortSignal`. It returns the same credential-free
`resolved`, `unverified`, and `rejected` decisions, evidence fields, static
`availability`, and stable rejection codes (`unknown_selector`, `unknown_profile`,
`invalid_request`). Cancellation returns `status: "unverified"` with
`reason: "cancelled"`. It shares the CLI's bounded cache snapshot and read-only
registry/settings reads and never creates a session, broker, credential store
entry, or journal, opens credentials, refreshes tokens, or contacts providers.

## Prompt revision payloads

Use `gjc sdk session raw global --op session.revise --idempotency-key <key> --json-input '<payload>'` through the existing Broker lifecycle route. Edit payloads contain `sessionId`, `entryId`, optional `action:"edit"`, and `body` and/or canonical `images`. Image-only edits normalize the body to an empty string and still require native image decoding/validation. To select a retained answered sibling without provider work, send exactly `{"sessionId":"...","entryId":"...","action":"select"}`; body, images and unknown fields are rejected. No direct per-session revision control is admitted.

## Command-local help

Discovery is static and inert for every public SDK and daemon parent, leaf and
alias; it does not initialize a broker, settings, transport or evidence store.
Use the deepest known command for its arguments, applicable options and risks:

```sh
gjc sdk session raw query --help --json
gjc daemon reload --help --help-section options --help-page 1
```

`-h` is equivalent to `--help`. Sections traverse in this fixed order:
`overview`, `usage`, `children`, `arguments`, `options`, `examples`, `recovery`.
The defaults are `overview` and page `1`; an empty section has a valid page 1.
Each response includes only the selected node and, in `children`, its immediate
children. Follow the returned `next.argv` unchanged, including
`--help-revision <sha256>`, section, page and `--json` when selected. A changed
revision requires a new traversal; do not merge pages from different revisions.

Valued selectors accept separate or `=` operands. Pages are positive decimal
safe integers. Repeated/invalid selectors, selectors without actual help, and
unknown descendants fail with usage exit 2 at the nearest known command.
`--help=json` is unsupported. Option values and tokens after `--` do not activate
help or JSON mode. Syntax containing `<placeholders>` is documentation, not a
ready-to-run recovery command.

Text and `gjc.command-help` version 1 JSON responses are each at most 8192 UTF-8
bytes including the newline. Text escapes controls and labels display literals;
never paste escaped display text as shell argv. Complete entries have stable
IDs. Oversized values use non-executable base64 fragments: concatenate contiguous
`offsetBytes` ranges, verify `totalBytes` and `sha256`, then decode the complete
UTF-8 JSON value. `sectionComplete` ends a section; only `documentComplete: true`
with `next: null` ends traversal. Help paging never reruns an operation.

## Broker authority

`list`, `inspect`, `send`, `status`, and `tail` resolve sessions through the
SDK broker and Router. The Router validates indexed endpoint authority and keeps
the connection credential in SDK core; the CLI receives only credential-free
results. The broker is started on demand (`ensureBroker`) when discovery is
absent, and an unavailable broker fails closed with a typed operational error
(exit 1).

### Attach-only mode

Set `GJC_SDK_BROKER_AUTOSTART=0` when a supervisor (for example a system
service) owns the broker. Every SDK client entry point — `gjc sdk session`,
`gjc sdk search`, `gjc sdk spawn`, the SDK and coordinator MCP servers, ACP,
and session hosts — then only attaches to a live, reusable broker and never
spawns, retires, or restarts one. When discovery is absent, stale, names a
dead process, or names a live broker this client cannot reuse, the call fails
with `broker_unavailable` (exit 1) and leaves the incumbent untouched. Broker
management refuses too, before any effect: `gjc doctor` broker restart reports
`attach_only_refused`, and `scripts/restart-sdk-broker.ts` exits with an error
without closing hosts or stopping the broker. Restart through the supervisor
instead. Any other value, or an unset variable, keeps on-demand startup. The
broker entrypoints ignore the variable, so it is safe for broker descendants to
inherit it. A supervisor that wants its broker's session hosts to stay
attach-only sets the variable on the broker process as well.

`--attach-only` is the per-invocation flag form on `gjc sdk session …`,
`gjc sdk search`, `gjc sdk spawn` and `gjc mcp-serve`. `gjc sdk serve` needs
neither: it only reads broker discovery and never starts a broker.

### Supervised broker: `gjc sdk broker run`

`gjc sdk broker run [--agent-dir <dir>]` is the stable foreground broker
command for supervisors such as systemd or launchd. It owns the broker for the
agent directory (default: the configured agent directory; a relative path
resolves against the current directory) and never detaches: the published
discovery pid is the supervised process itself.

- It serves until SIGTERM or SIGINT, stops gracefully (discovery is removed),
  then exits with the signal status: 143 for SIGTERM, 130 for SIGINT. Under
  systemd, set `SuccessExitStatus=143` so a normal stop is not reported as a
  failure.
- It exits 1 without serving when another live broker already owns the agent
  directory (even one this version cannot reuse), or when startup fails. It
  never retires the other owner. Startup also fails when the off-thread
  publication-liveness watchdog cannot be armed. That attempt removes its
  discovery file and lock instead of leaving a live pid published without
  the watchdog.
- It exits 1 when it stops abnormally while serving: its discovery root was
  lost or replaced, or its heartbeat could not be renewed. A requested
  `broker.shutdown` is a clean stop (exit 0). Use `Restart=on-failure`.
- It is SIGKILLed (signal status 137, not exit 1) when a discovery
  publication write blocks the process so the event loop cannot reach that
  same liveness deadline (`publication-liveness-timeout`, `max(60s, heartbeat
  TTL × 4)`). `Restart=on-failure` still restarts it; do not add 137 to
  `SuccessExitStatus`. The watchdog does not write a diagnostic before SIGKILL,
  so a blocked stderr cannot postpone termination. While the event loop is still running, the
  exit-1 path above is the one that runs.
- Pair it with attach-only clients (`GJC_SDK_BROKER_AUTOSTART=0`) so nothing
  else starts a competing broker. Set the variable on the broker unit as well
  if its session hosts should stay attach-only.

```ini
[Service]
ExecStart=/path/to/gjc sdk broker run --agent-dir /home/me/.gjc/agent
Environment=GJC_SDK_BROKER_AUTOSTART=0
SuccessExitStatus=143
Restart=on-failure
```

`--agent-dir` selects the broker state directory. It may appear at the session
family level before the verb (`gjc sdk session --agent-dir <dir> list`) or on a
leaf command. `--repo` selects the workspace directory for scoped listing or
saved-session resolution (default: the current directory). For compatibility,
`inspect`, `send`, `status`, and `raw query` also accept `--repo`, but ignore it:
the exact session ID selects the broker target. Successful calls print a
path-free warning to stderr. Failed `--json` calls keep stderr empty and return
their structured error; command-local help identifies `--repo` as compatibility-only.

## Semantic verbs

### list

`gjc sdk session list` queries the broker `session.list` global and projects
every indexed session into the versioned row DTO (`SESSION_ROWS_VERSION`). Each
row is credential-free and carries:

The list is fully paginated before scope filtering. By default its effective
scope is `repo`. Select a scope with:

```sh
gjc sdk session list --scope repo|cwd|worktree|all [--repo <path>]
```

`--repo` is the selected workspace path and defaults to the process cwd. The
result reports the effective `scope` and a bounded credential-free `selection`
descriptor containing the canonical selected path and, for Git selections,
the canonical worktree root and Git common directory.

- `repo` matches the canonical Git common directory, so the main checkout and
  linked worktrees are included while another repository is excluded.
- `worktree` matches only the selected path's canonical containing worktree.
- `cwd` matches only the exact canonical selected workspace; nested directories
  do not match.
- `all` preserves the complete unfiltered Broker listing.

For a path outside Git, `repo` and `worktree` fail with the typed
`not_a_repository` operational error and an actionable suggestion to use
`cwd` or `all`; they never broaden the result. `cwd` remains available for an
exact canonical path match. Unreadable or removed row workspaces are excluded
from Git scopes deterministically and reported in `warnings`.

The raw global `session.list` route remains unfiltered, and `inspect`, `send`,
`status`, `tail`, `close`, `retire`, and raw control/query behavior is unchanged.

For a process-isolated caller that needs bounded discovery, request exactly one
Broker page instead of the semantic all-pages list:

```sh
gjc sdk session raw global --op session.list --page --limit 20 \
  --agent-dir <agent-dir>
gjc sdk session raw global --op session.list --page --cursor <opaque-cursor> \
  --limit 20 --agent-dir <agent-dir>
```

`--page` preserves the Broker page envelope, including `indexSeq`, `warnings`,
the bounded `sessions` array, and the opaque `continuationCursor`. The cursor
is a snapshot continuation: pass it back unchanged, with the same `--limit`,
and never restart from the first page or locally slice an all-pages result. A
continuation cursor cannot be combined with `cwd` or `resolveSessionId`; exact
saved-session resolution is a separate, single-page lookup.
Semantic `gjc sdk session list` remains the fully paginated, scope-filtered
operation.

- `sessionId` and the `locator` (`cwd`, `worktreeRoot`, `stateRoot`), where `cwd`
  is the canonical workspace directory and `worktreeRoot` is the canonical Git
  worktree root or `null` outside a worktree;
- `endpointGeneration`, `pid`, `live`, `deleted` (tombstone), `indexSeq`;
- `hostIncarnation` and `identityProvenance` (`composite` | `legacy`);
- `activity` (`{state: active|idle, at}`) and `lastHeartbeatAt`;
- `terminalUncertain`, `lifecycleRequestId`, `endpointMtimeMs`;
- `ambiguous` when the same `sessionId` has more than one unresolved
  authority-fencing `stateRoot` (cross-repo duplicate). A proven non-endpoint
  bookkeeping registration (the direct-session GC fence row, endpoint
  generation 0) stays indexed without fencing endpoint attachment; every other
  unresolved root, including an unproven generation-0 `lifecycle_terminal`
  claim, still fences.

### inspect

`gjc sdk session inspect <sessionId>` renders one indexed row from the broker.
It never reads endpoint discovery records directly: a missing or unavailable
broker fails closed rather than exposing endpoint authority outside SDK core.

### send

`gjc sdk session send <sessionId> --text <prompt>` submits an ordered
`turn.prompt` carrying a caller-chosen operation reference (a ULID by default,
or `--op-ref`). The result envelope reports `accepted` with the receipt and the
operation reference used for later reconciliation.

- `--wait` polls `turn.result` with `kind: "prompt"` until the prompt reaches a
  terminal state or the wait window (`--timeout-ms`, default 30s) elapses.
  `send --wait` never cancels a running turn; a window that elapses before a
  terminal state is reported as `wait_timeout` with the last observed status.
- `send` only starts a new turn. While the session is running a turn the host
  refuses `turn.prompt` before admission, and the CLI reports error code `busy`
  with `outcomeCertainty: "not-applied"`. To correct the running turn use
  `raw control <sessionId> --op turn.steer --json-input '{"text":"..."}'`;
  otherwise wait for the session to become idle and send again.

- `--text` and the JSON input sources (`--json-input`,
  `--json-input-file` — which must be a `0600` regular file —
  `--json-input-stdin`) are mutually exclusive for the prompt body.
- File input is read through one descriptor, rejects symlink/replacement races,
  and is capped at 4 MiB before JSON parsing.

### status

`gjc sdk session status <sessionId> <opRef>` performs a lossless `turn.result`
lookup with `kind: "prompt"` for a previously submitted operation reference and
returns the full reconciliation record plus a `summary.completed` flag.
See [lossless prompt results](#lossless-prompt-results).


### tail

`gjc sdk session tail <sessionId>` replays the retained transcript from the
durable checkpoint and then follows the live event-ring frames, emitting the
default tail kinds (session lifecycle and turn lifecycle events) plus retained
transcript entries.

- `--strict` fails closed with `retention_gap` (exit 1) when retained history
  or the event ring dropped entries before the checkpoint.
- `--until-idle` exits once the current turn reaches a terminal state; a session
  close exits any tail as `terminal: true`, while a bare live tail otherwise
  remains attached until `--timeout-ms`. Each item carries `revision` (the durable checkpoint revision); the triple `(revision,generation,seq)` is unique for the session, so key idempotency on it. An event's `seq` restarts only when the session host starts, with a new `generation`. Lifecycle
  events that carry a `(generation, seq)` position are reconciled and emitted in
  that canonical order rather than arrival order, so a retained terminal event
  from an earlier turn does not complete a newer turn that is still running, and
  a terminal event observed live is not undone by replayed history that arrives
  after it. Positioned event items are emitted canonically ahead of an
  arrival-ordered segment of events that carry no position; such an event stays
  visible but cannot supersede a positioned turn state. Different lifecycle
  kinds claiming the same `(generation, seq)` fail closed with `protocol_error`
  (exit 1) because no order between them can be proven, and that conflict
  outranks an otherwise successful idle or close completion. A canonical
  position is a pair of non-negative safe integers. A replayed event-ring row that
  states either coordinate property must state both validly; a row claiming only
  one coordinate, or a null, negative, fractional, non-finite, or
  unsafe-integer coordinate, fails closed with `protocol_error` rather than
  being treated as unpositioned. Only a row that states neither coordinate is
  unpositioned. Retained transcript entries are deduplicated independently of
  event-ring rows and are not event-ring authority, so a transcript row that
  projects the same kind and position as a real event never suppresses it. For a
  specific prompt operation, `status <sessionId> <opRef>` remains the lossless
  authority.
- `--all-events` widens the emitted set to every event-ring kind.
- `--cursor` resumes from a saved signed checkpoint claim. `session.checkpoint`
  verifies the unexpired claim and exchanges it for a fresh connection-owned
  cursor pinned to the exact prior revision; direct cross-connection cursor
  consumption remains rejected, so reconnect never echoes or rewinds a cursor.
- `--after-transcript-id` selects the caller's last observed transcript row;
  live resumes require it alongside `--cursor`, while offline tails may use the
  boundary directly. The boundary is recoverable: an unknown row leaves the
  retained snapshot intact, while a boundary older than the retained window
  fails closed with a retention gap.
- `--timeout-ms` bounds live follow; a session whose lifecycle already ended
  (terminal or `terminalUncertain`) replays retained history and exits instead
  of hanging.

A deleted session has no tail (`session_deleted`). A stopped session replays
its retained transcript without an endpoint (offline source), bounded to the
most recent retained entries.

### close

`gjc sdk session close <sessionId>` is the official semantic wrapper for the
`session.close` broker global. It ends one live session: the broker validates
indexed authority, asks the host to shut down gracefully, escalates to SIGTERM
against the durably identified session process when graceful teardown exceeds
the bounded deadline, and appends terminal `session_closed` evidence. A session
whose ownership is `terminalUncertain` is normally refused rather than
signalled. A row left by a failed close can be closed again when it still names
one exact identity — same session, generation, state root, pid, and recorded
process incarnation, unambiguous, with no newer generation, and backed by a
successful launch in the lifecycle ledger: a live host with that incarnation is
stopped through the verified escalation, an already-exited host is cleaned up
without any signal, and only after the exit is proven and the endpoint is gone
an ordinary terminal close is recorded so `session.delete` can proceed. After
that recovery, a previously refused `session.delete` row that never started an
effect is settled so deletion proceeds normally; a delete that may have started
removing files stays fenced. If the broker restarts or the ledger write fails
after the terminal close is recorded, a later close or delete for that exact
recovered identity retries the ledger settlement. Rows from an uncertain create
remain with `retire`; `forcedStaleRelease`, `--if-idle`, and mismatched,
unreadable, or missing incarnations keep their existing refusal. A retry that
fails again leaves the row uncertain. When the final recheck finds the host
already gone, the response does not claim that a signal was sent.

```sh
gjc sdk session close <sessionId> [--if-idle] [--agent-dir <agent-dir>] [--idempotency-key <key>]
```

Closing never attaches to the session. A Router attachment registers the
calling process as a live client and renews the host's abandonment window,
which is the opposite of the intent, so the lifecycle mutation is answered by
the broker over its own client.

`--idempotency-key` is optional here, unlike the raw `session.close` global. The
default request key is derived from the session id and the current endpoint
generation/incarnation. A retry against the same live host replays the same
lifecycle request; a host resumed under the same session id receives a fresh
request identity and is closed by a new lifecycle operation. Pass
`--idempotency-key` explicitly to supply a caller-chosen attempt key. When the
listed session is already closed or `terminalUncertain`, a default-key close
that gets a stored `terminal_uncertain` response retries once with a derived
recovery key; an explicit `--idempotency-key` never auto-retries and keeps its
idempotent replay. If a recovery retry still leaves the outcome uncertain,
rerun with a new explicit `--idempotency-key` to start a fresh close attempt.

`--if-idle` passes `ifIdle: true` to the existing broker operation. The runtime
atomically checks streaming and pending turns, prompt queues, running owned
async jobs, foreground bash, side questions (including credential lookup), and
an in-flight session recap request, then fences prompt admission until shutdown.
`--if-idle` combined with a JSON input whose `ifIdle` is anything other than
`true` is rejected as a usage error before the broker is contacted. Prompt
continuations, completion delivery, `/btw`, and IRC/background side turns
cannot start after that fence. A busy host returns `busy` without closing or
signalling it and remains usable. Retry the
same key after it becomes idle: `busy` retains the request binding but is not a
terminal ledger result. The error's recovery step says the same (inspect, wait,
rerun the same close) for `gjc sdk session close` and for
`gjc sdk session raw global --op session.close`; it never recommends steering.
The default derived key includes the idle-only mode so
it cannot collide with an ordinary forced close. An unsupported or unreachable
runtime refuses idle-fenced close rather than falling back to process signals.
Once close is accepted, runtime teardown proceeds even if the close response is
dropped or rejected. The caller can still receive a refused/uncertain outcome
when that acknowledgement is lost. Managed spawn cleanup accepts an already-gone
substrate only with the exact pinned host-exit proof; identity mismatch stays refused.

An idle-fenced close settles a spawned child's spawn authority only after the
generic close has proven that the host exited. It skips the early
spawn-authority path that an ordinary close takes, so a spawned child that is
no longer indexed by the broker gets the generic lifecycle `not_found` and its
spawn authority stays active: `--if-idle` cannot retire it, and repeating it
with the same key only replays that refusal. `gjc sdk session close` itself
looks the session up through the broker and refuses an unindexed session with
`not_found` before sending any close request. To
recover, first confirm that the child should stop (it no longer appears in
`gjc sdk session list`, so use the master's own record of the spawn), then
send an ordinary close (no `ifIdle`) with a new key, for example
`gjc sdk session raw global --op session.close --idempotency-key <new-key>
--json-input '{"sessionId":"<childId>"}'`. That path routes through the spawn
authority and closes only an exactly re-proven substrate, but it performs no
idle check. Children orphaned by master loss are also reaped automatically (see
the spawn section below).

`busy` and an unindexed session's `not_found` are public refusal codes with
`outcomeCertainty: "not-applied"`. `busy` is retryable, while `not_found` is not.
This no-effect proof is specific to the unindexed ordinary-close check.
Generic lifecycle `not_found` failures retain `outcomeCertainty: "unknown"`.
`endpoint_stale` remains a terminal ledger result and requires re-resolving
authority and using a new key. It can arise during generation revalidation
after close dispatch or shutdown escalation, so the code alone does not prove
that nothing happened. Unlike `busy`, resetting it would discard effect
uncertainty. The exception is a session whose indexed row has no live endpoint
authority: `gjc sdk session close` reports `endpoint_stale` with
`outcomeCertainty: "not-applied"` because it refused before sending any close.
Without `--if-idle`, forced-close behavior is unchanged.

### retire

`gjc sdk session retire <sessionId>` is the official semantic wrapper for the
`session.reconcile_uncertain` broker global. It retires an indexed
`terminalUncertain` create effect only when exactly one matching uncertain
create identity exists, the recorded host is proven exited, the endpoint is
absent, and any lifecycle marker/readiness leftovers are regular files bound to
that same PID and incarnation. The broker removes only those verified
leftovers, appends terminal `session_closed` evidence, and converts the
matching lifecycle receipt to a terminal error. Ambiguous identity, live or
unverifiable hosts, endpoint presence, malformed leftovers, and mismatches
refuse without signalling a process. Supply `--idempotency-key`; the JSON
input is read from a `0600` file or stdin when it contains proof material.

## External tool permission approvals

Native SDK-only and broker-backed session hosts expose the polling approval contract
below to machine SDK clients without requiring a reverse permission provider.
Local machine controllers can also use the existing raw CLI hatch:

```sh
gjc sdk session raw control <sessionId> --op permission.channel.set --json-input '{"enabled":true}' --json
gjc sdk session raw query <sessionId> --query permission.requests.list --json
gjc sdk session raw control <sessionId> --op permission.respond --json-input '{"sessionId":"<sessionId>","id":"<requestId>","optionId":"allow_once"}' --json
gjc sdk session raw control <sessionId> --op permission.respond --json-input '{"sessionId":"<sessionId>","id":"<requestId>","optionId":"reject_once","comment":"Use a read-only command instead"}' --json
gjc sdk session raw control <sessionId> --op permission.channel.set --json-input '{"enabled":false}' --json
```

`permission.channel.set` (C58) accepts exactly `{enabled:boolean}`. Enabling
installs the session-owned provider and sets `permission_mode.set` to `prompt`;
re-enabling an enabled channel is a no-op. A live reverse/ACP permission provider
conflicts rather than being replaced. Disabling cancels pending requests, removes
the polling provider, and **does not restore allow mode**. Unconfigured prompt
sessions remain fail-closed. Explicit `allow`/`deny` policy still takes precedence.

`permission.requests.list` (Q33) takes no fields or cursor and returns a live
`result` with `{sessionId,enabled,requests}` (not a retained page). Each request
contains an opaque `id`, the `sessionId`, ISO `expiresAt`, the offered `options`,
and `toolCall` with `toolCallId`, `toolName`, title, `rawInput`, available content
and path locations. Use that input for command/path cards and proposed-change
previews; content is tool-dependent, not a promise of a precomputed diff. Ordinary
edit/write calls retain their existing policy and do not acquire new approval
requirements. These records can contain sensitive command or file content: render
as untrusted text, avoid logging it, and use the secure JSON file/stdin input
surfaces for sensitive response material.

`permission.respond` (C59) requires exactly `sessionId`, request `id`, and an
offered `optionId`; optional `comment` (at most 4096 characters) is accepted only
for rejection options and reaches the agent as the tool rejection reason. The
first valid response returns `{accepted:true}`. Wrong-session, malformed,
unknown-option, expired and duplicate responses fail without granting permission.
Use offered IDs, not caller-supplied option kinds. Existing always decisions keep
their existing per-tool session cache semantics.

Pending waits expire after 60 seconds and cancel on tool abort, channel disable,
policy/provider changes or runtime shutdown/replacement. There are at most 64
pending requests and 192 KiB of aggregate serialized evidence; excess requests
fail closed. Requests and enablement are memory-only: after host restart explicitly
enable again. CLI disconnection alone does not cancel a request. All three
operations require local authenticated machine control authority; they are not
exposed to model-facing MCP, ACP or chat adapters. They use the normal SDK session
attachment authorization, not a separate bearer lease.

## Raw hatch

`gjc sdk session raw <control|query|global>` dispatches exactly one SDK
operation and returns the broker/host response:

- `raw control <sessionId> --op <operation>` — one control operation with
  `--json-input*`; `--confirm` confirms destructive control operations.
  Turn control ids are `turn.prompt`, `turn.steer` (`{"text":...}`),
  `turn.follow_up`, `turn.abort` and `turn.abort_and_prompt`. An unknown id is
  a usage error (exit `2`, diagnostic `sdk_unknown_operation`) and is never
  dispatched.
- `raw query <sessionId> --query <operation>` — one query; `--cursor` passes a
  continuation cursor.
- `raw global --op <operation>` — one broker global. Lifecycle globals
  (`session.create`, `session.fork`, `session.resume`, `session.close`,
  `session.delete`, `session.revise`, `session.reconcile_uncertain`, `session.lookup`) require
  `--idempotency-key`. Exit-receipt operations (`session.exit_receipt`,
  `session.acknowledge_exit_receipt`) are also available on this route without
  `--idempotency-key`.

`btw.ask` answers one ephemeral side question (`/btw`) from the selected
session's current context: `{"question":"..."}` in, `{"reply":"..."}` out. It
owns no turn and appends nothing to the session transcript, so it needs no
`--idempotency-key` and no `--confirm`. A second question asked while the first
is still answering is refused with `busy`, questions outside the `/btw`
contract (empty, or over 16 KiB of UTF-8) are refused as usage errors, and a
host without an ephemeral runner answers `unavailable` instead of admitting
turn work:

```sh
gjc sdk session raw control <sessionId> \
  --op btw.ask \
  --json-input '{"question":"what changed in this repo?"}'
```

A stateless client asks a follow-up by resending its earlier side exchanges,
oldest first, as `exchanges: [{ "question": "...", "reply": "..." }]`. Each
entry must be exactly that shape, with a nonempty `question` and a string
`reply`; any other input field, or a malformed entry, is refused as
`invalid_input`. The host bounds the list the same way the TUI `/btw` panel
bounds its own history: it keeps the newest 12 exchanges that fit 64 KiB of
UTF-8 in total, in order, cuts each question to 16 KiB and each reply to 32 KiB
at a character boundary, and drops the older exchanges. The exchanges are used
only for that answer and are never written to the session transcript.
`runtime.capabilities.btwAskExchangesVersion` is `1` when the host supports
`exchanges`; older hosts accept and silently ignore the field, so check the
capability before relying on follow-up context:

```sh
gjc sdk session raw control <sessionId> \
  --op btw.ask \
  --json-input '{"question":"and the tests?","exchanges":[{"question":"what changed in this repo?","reply":"The SDK host."}]}'
```

`session.lookup` is a read-only reconciliation of a previously submitted
`session.create`. Reuse the caller request key and the same create target that
were retained before dispatch; GJC derives the Broker identity and fingerprint
inside the lifecycle boundary. It never calls `session.create` and never
replays session work:

```sh
gjc sdk session raw global --op session.lookup \
  --idempotency-key <create-request-key> \
  --json-input '{"cwd":"/absolute/path/to/repo"}' \
  --agent-dir <agent-dir>
```

The credential-free result identifies the original operation and request key.
`status: "found"` carries the canonical session result; `pending`,
`not_found`, `conflict`, `uncertain`, and `terminal` are distinct structured
outcomes and retain `certainty` and the recovery identity. A missing record is
not proof that the create did not execute, so callers must not resubmit solely
because lookup reports `not_found`. Reconciliation failures exit nonzero while
preserving the structured outcome in JSON.

### Resume of a session another process holds

`operation_failed` with diagnostic `lifecycle_session_held` on a `session.resume`
means the broker's code was `live_session` and it named a holder: another gjc process
holds the session for writing and published no SDK endpoint within the broker's
wait, so no session host was launched. This happens under
`session.ownership.mode: enforce`, the default. `observe` waits briefly and then
goes on as before. The broker's message names the holder but is never rendered. A
`live_session` without a holder (a live session whose endpoint authority is
unavailable) gets no diagnostic. Retry with a new idempotency key once the holder
is ready, because the same key replays this answer. Otherwise fork the session.

### Legacy lifecycle admission fence

`operation_failed` with diagnostic `lifecycle_legacy_history_ambiguous` means the
broker refused the **new request before dispatch** because a pre-index ledger
row cannot establish that its target is unrelated. The underlying broker code is
`legacy_lifecycle_ambiguous`, distinct from key reuse (`idempotency_conflict`) and
an already admitted operation with an uncertain effect (`terminal_uncertain`).
The public outcome and retryability remain `unknown`: refusing this request does
not settle earlier effects.

- Preserve the original operation, caller request key, exact target/input, and
  ledger. A new key, empty/config-only transcript, `live:false`, or `deleted:false`
  is not proof that a legacy effect did not occur. Do not force deletion or edit,
  truncate, or remove the ledger.
- For a prior `session.create` whose original key and create target are known,
  use the read-only `session.lookup` command above. `not_found`, `conflict`, and
  `uncertain` do not authorize another mutation. Public lookup currently supports
  create only; do not invent a lookup for delete or close.
- `retire` is limited to its complete identity-bound uncertain-create proof.
  It is not an override for opaque legacy rows. Missing original identity or
  terminal effect evidence requires operator/maintainer investigation; there is
  no automatic safe retirement for such a row. Preserve it unresolved.
- Proven final `terminal_ok`/`terminal_error` legacy rows recording only other
  sessions may already pass admission with an unrelated key. Rows recording the
  target, lacking target evidence, or reusing its key remain fenced. The one
  exception is a `terminal_error` row whose own content proves a refusal before
  any effect. Its response must be `ok: false` with an allowlisted refusal code
  (`model_profile_registry_error` or `unknown_model_profile`), with only `code`,
  `message`, and `details` in the error. The row must carry no field beyond
  those such a refusal wrote (no session, effect marker, effect intent, durable
  effects, startup failure, cleanup state, or unrecognised field). Its history
  must never have reached `effect_started`, `awaiting_ready`, or
  `terminal_uncertain`. Ledger compaction keeps that history for such rows, so
  the answer is the same after compaction and restart. An
  example is a `session.create` refused because its model profile could not be
  resolved. Every release that wrote unkeyed rows (v0.11.0 through v0.13.0)
  emitted those codes only before a request's first effect, or after an effect
  transition that recorded the session and marker. Such a row therefore changed
  nothing, so it does not fence session-targeted requests. For a row whose
  identity is bound to its target, that holds even when the request reuses the
  row's key for another target and another legacy row records the row's earlier
  target, because no earlier effect exists to repeat. A row written before
  target binding is looked up by operation and key alone. While no keyed row
  holds that key, a request that reuses it for another target is refused with
  `idempotency_conflict` before this check runs. Once a request for the same
  operation has been admitted under a target-bound row's key for another target
  and has recorded its own row, an exact retry of the original refused request
  gets `idempotency_conflict` instead of its stored refusal for as long as that
  row is retained. No effect is repeated or lost, and no other session is
  touched.
  Other legacy rows are still checked on their own. Every other refusal code
  stays fenced, including spawn, readiness, close, flush, and generic
  `invalid_input` failures. Unresolved
  `accepted`, `effect_started`, `awaiting_ready`, and `terminal_uncertain` legacy
  history stays fenced even for an apparently unrelated empty session. Recovery
  after restart marking a row `terminal_uncertain` is not proof of no effect.
- `session.spawn` claim mirrors are not legacy requests. Current brokers mark
  each mirror with `spawnAnchor: true` in its row, and a marked mirror never
  fences, even after its claim leaves `sdk/spawn-authority.jsonl`. Mirrors
  written by brokers that predate the marker have no durable field, position, or
  timestamp that proves they are mirrors (in-place legacy migration rewrites
  row timestamps), so the broker never infers them. The original spawn caller
  key in first-hand evidence can still prove a mirror through its spawn-specific
  HMAC identity; without that proof they stay fenced like any other unkeyed row.
- Operator release of a pre-marker mirror: preserve the original
  `sdk/broker.identity`, ledger and first-hand evidence (for example session
  transcripts containing the original `--idempotency-key`). With the broker
  stopped, dry-run
  `gjc sdk broker attest-spawn-anchors --evidence ./preserved-transcripts --json`.
  Include both `<agentDir>/sessions` and `<agentDir>/blobs` as evidence directories:
  caller keys can appear only in blob-backed transcript content.
  Repeat `--evidence <path>` for additional files or directories, and use
  `--agent-dir <dir>` for a non-default agent directory. Add `--write` after
  inspecting the counts to atomically union proven mirrors into
  `sdk/lifecycle-ledger.spawn-anchor-attestation.json` (mode 0600). The command
  requires a single writer: never run multiple attestation writers for the same
  agent directory at once, because concurrent union writes can lose additions.
  It only releases unrelated lifecycle admission fences. It does not reconstruct
  spawn claims, settle earlier effects, or authorize replay of old spawn requests.
  Keys are accepted up to the same 512-character limit as `session.spawn`.
  The command
  reads the ledger and optional spawn-authority journal without opening or
  changing either store. It requires the existing original broker identity key
  and never creates one. Malformed state or an unreadable/malformed existing
  attestation fails without writing. The ledger must also fit the bounds the
  broker applies when it opens it (64 MiB, 10,000 rows, 8 MiB per row by
  default), because the broker refuses to open a ledger past them, so an
  attestation computed from it would never load. An
  existing attestation must fit the same 64 MiB bound and list only lowercase
  64-character hex identities; any other entry is refused rather than
  republished, and a union that would exceed the bound is not written. A failure before rename leaves the previous
  attestation unchanged; failure of directory synchronization after rename reports
  an unknown publication outcome rather than claiming that nothing was written.
  Evidence scanning recursively reads regular
  files only, skips symlinks, and counts unreadable files and files larger than
  256 MiB as skipped. Output contains counts, write status and the attestation
  path, never caller keys, evidence tokens or identities.
  A key is recognized only as an intact token: evidence is split on whitespace,
  quotes, backslash and `,;|=()[]{}<>`, and tokens with control characters or
  longer than the spawn key limit are ignored. A key containing one of those
  separators therefore stays unproven even when it appears verbatim, so
  `unproven` never establishes that a row lacks spawn provenance. On failure,
  keep the broker stopped: the error envelope names only inert recovery steps,
  because any broker-contacting command can autostart it and load an uncertain
  attestation or create a replacement identity key.
  `candidates` counts eligible rows after excluding current claims and existing
  attestations. `alreadyAttested` counts eligible ledger identities already
  listed in the file, not old entries absent from the ledger; all existing
  attestation entries are preserved in the union without pruning.
  Proof matches each candidate against HMAC-SHA256 with the original broker
  identity key and the exact spawn identity inputs `3|session.spawn|<caller-key>`
  and `4|session.spawn|<caller-key>|`. Those operation-specific inputs prove a
  spawn mirror, not a create, close or delete request. Current claim mirrors and
  already-attested identities are excluded. Unproven rows stay fenced. The file
  takes effect at the next broker start for the same agent directory; the
  restart notice names that directory, shell-quoted (on Windows the notice
  quotes for PowerShell and says so; cmd.exe needs its own quoting). Restart
  through the external supervisor for `gjc sdk broker run --agent-dir <dir>`.
  To restart a
  running on-demand broker, set `GJC_CODING_AGENT_DIR` to that directory for
  both `gjc doctor --check service`, which reports its broker target id, and
  `gjc doctor --fix --repair service.restart-owned --target <id> --allow-risk service-interruption --yes`
  (see [doctor](doctor.md));
  if none is running, the next `gjc sdk session`, `search` or `spawn` command
  run with `--agent-dir <dir>` starts one, unless `GJC_SDK_BROKER_AUTOSTART=0`
  or `--attach-only` makes that command attach-only. From a source
  checkout, `bun run restart:sdk-broker -- --agent-dir <dir>` also restarts it
  (the script is not part of installed builds). The attestation command never
  restarts the broker. It resolves `--agent-dir` against the current
  directory and refuses a result that no broker can run for: one containing
  control characters (including newlines), U+2028 or U+2029, or longer than
  4096 characters.
  The broker itself never writes or derives this file. It honors a listed
  identity only while that identity's entire
  history is a single unkeyed, unmarked `accepted` row with no session target
  and no quarantined or corruption-uncertain history; other entries, and the
  whole file when it is malformed or cannot be read (for example a directory or
  a file without read permission), are ignored and stay fenced. On POSIX the
  broker opens the file without blocking and without following a final-component
  symlink: a symlink, FIFO, device or other non-regular file counts as
  unreadable (on Windows a symlink is followed). A file larger than the
  lifecycle ledger byte bound (64 MiB by default) is ignored as oversized. An unreadable or oversized
  file is logged as a broker warning and never stops the broker from starting. A still-fenced
  identity keeps returning `legacy_lifecycle_ambiguous`. Removing an identity
  restores its fence at the next broker start.

This diagnostic identifies the actual admission guard without exposing ledger
identities, request hashes, filesystem paths, credentials, or broker free text.
Other failures do not receive it; do not attribute every unknown delete outcome
to legacy history.

A separately connected local controller can stop the active turn and its exact
owned work with an explicitly confirmed operator abort:

```sh
gjc sdk session raw control <sessionId> \
  --op turn.abort \
  --json-input '{"mode":"terminal","scope":"owned","operator":true}' \
  --idempotency-key '<unique-key>' \
  --confirm
```

The JSON input accepts only operation fields (`mode`, `scope`, `operator`).
`--confirm` and `--idempotency-key` are CLI authority inputs, not JSON fields.
The exact `operator:true` shape is routed through the local Broker, which
revalidates the current endpoint identity and injects a process-bound private
capability before dispatch. MCP, ACP, notifications, and ordinary SDK endpoint
requests cannot mint operator authority: copying `operator:true` and
`confirm:true` into a public control frame is rejected. Omitting confirmation,
omitting the key, or supplying `operator:false` fails closed without invoking
the terminal-abort surface. Non-operator terminal abort retains its existing
connection-ownership semantics.

For a turn waiting on a workflow question (including deep-interview Round 0),
terminal abort cancels the pending ask and revokes its gate before reporting
`turn: "stopped"`; a late answer cannot resume that cancelled ask. Only
`turn: "stopped"` confirms termination. An `ok` envelope, `no_active_turn`,
`terminal_no_effect`, or an idle activity checkpoint is not equivalent proof.
An unanswered request remains uncertain; do not convert a timeout into success
by polling activity. Use the original idempotency key to replay or reconcile
that request's outcome. A fresh key creates a new abort request targeting the
turn active at admission; it reports `no_active_turn` only when no turn is
active at admission. A `scope:"turn"` abort can leave owned work running that
later starts a successor turn. If that successor is active when a fresh-key
abort is admitted, the new request targets and can stop the successor instead.
Already-running hosts retain their loaded implementation: upgrading the CLI
alone does not update a host's ask cancellation behavior. Resume or restart the
affected host through its normal lifecycle after coordinating any live work.

The route reaches every session host on the current gjc, including a TUI or a
direct CLI session the Broker did not launch. A Broker-launched host is bound by
its lifecycle request id; any other host publishes a process-local random marker
in its own endpoint registration in the Broker-owned session index, and the
Broker echoes exactly that marker. The marker never appears in endpoint
discovery, `session list`, or any SDK response, so an endpoint-token holder
cannot forge it. When the operator abort stops a turn, the host's terminal shows
`Turn stopped by a remote operator.` A host that published no marker (a gjc that
predates the operator route) is refused before dispatch with
`authorization_denied`, `outcomeCertainty: "not-applied"`, and diagnostic
`sdk_operator_control_unsupported`; unlike `endpoint_stale`, retrying the same
request cannot succeed until the session restarts on a current gjc.

`session.get_endpoint` is refused unconditionally: endpoint credentials remain
an SDK-core implementation detail. The raw hatch validates operation names and
adapter dispositions up front and never renders endpoint-disclosure results.

### Human goal stop

An operator terminal abort targets the selected execution, not the durable Ultragoal workflow. `/goal pause` and `/goal drop` disable only inline continuation. To abandon the run, enter `/goal drop --force` directly in the owning interactive TUI and confirm the prompt there.

There is no force-drop equivalent in the raw SDK CLI, Broker `session.control`, SDK `mode.goal.operate`, ACP, MCP or the model `goal` tool. A caller can supply `--confirm` and an idempotency key without human involvement. `runtime.capabilities.humanGoalStopVersion` is `1` on hosts that implement this fence; older hosts omit it and silently ignore `force` in `mode.goal.operate`, so clients must not route force-drop to them.

Durable cancellation must commit before terminal abort is dispatched. A persistence failure prevents abort dispatch and requires retrying the human stop. Cancellation records a ledger event, discards pending create requests, disables automatic continuation, drops the inline goal and demotes the workflow. Goals and receipts remain intact; unfinished goals are not marked complete. A cancelled run cannot be resumed or recreated by status, restore or compaction recovery; a new explicit start requires a new session.

Cancellation alone does not prove execution stopped. The TUI requests terminal abort with owned scope. With `GJC_SDK_DISABLE=1` and no notification host, it uses local owned-scope abort and can report both the turn and owned work stopped when the turn settles and owned-work registration proof is complete. An absent turn, missing proof, timeout or unavailable abort does not establish that owned work stopped. Independently requested work is not globally cancelled.
## Durable session exit receipts

The Broker keeps a durable exit receipt for every session host incarnation that
provably ended, independent of heartbeat freshness and later incarnations
reusing the same session id. A receipt carries `source` (`terminal_event` or
`process_exit`), `sessionId`, `locator`, `endpointGeneration`, `pid`, the
effective `hostIncarnation`, `reason` (`host_unregistered`, `process_exited`,
`detached_idle`, `session_closed`, or `session_deleted`), `endedAt`, and for a
terminal-event receipt the terminal event `indexSeq`. A receipt synthesized from
direct process-exit proof has no terminal index event and therefore omits
`indexSeq`. It survives a Broker or client restart because it is stored beside
the session index. When a terminal index event has no receipt sidecar — an
interrupted write or history from before receipts existed — replay and receipt
queries reconstruct the missing receipt from the retained terminal event without
disturbing an existing acknowledged tombstone; an older unacknowledged sidecar is
replaced when the retained terminal event has a newer `indexSeq`.

`session.exit_receipt` queries unacknowledged receipts by exact `sessionId` and
identity fields (`receiptId`, `endpointGeneration`, `pid`, `hostIncarnation`,
`processIncarnation`, `endpointIncarnation`, `stateRoot`) and returns the latest
matching receipt or `null`. A missing receipt is not proof of exit. Callers
must match the receipt's session and host incarnation before settling a held
turn. When a query finds no receipt for a dead indexed host, the Broker proves
that exact process exit at once instead of waiting for the periodic dead-host
sweep, including a dead superseded generation whose exit is recorded without
changing current-generational authority.

`session.acknowledge_exit_receipt` marks one matching receipt acknowledged and
is idempotent; acknowledged receipts are retained as tombstones and excluded
from later queries. Acknowledging requires `receiptId` or a filter that matches
exactly one receipt; a filter matching multiple receipts (for example a reused
PID or shared generation) is rejected as `invalid_input` and clears nothing.
The same rule applies to the SDK client's `acknowledgeExitReceipt` method.
Both operations are available through the raw global CLI:

```sh
gjc sdk session raw global --op session.exit_receipt \
  --json-input '{"sessionId":"<session-id>","hostIncarnation":"<incarnation>"}'

gjc sdk session raw global --op session.acknowledge_exit_receipt \
  --json-input '{"sessionId":"<session-id>","receiptId":"<receipt-id>"}'
```

## Lossless prompt results

`turn.result` with `kind: "prompt"` reports `admitted`, `accepted`, `in_flight`,
`terminal_ok`, or `failed`. `admitted` covers a submission whose preflight (such
as a pre-prompt compaction) is still running before acknowledgement; a rejected
or cancelled preflight reports `failed` with `receiptState: "missing"`. Only retained-record capacity eviction yields
`unknown`. `turn.prompt_status` remains a legacy prompt-only alias. A prompt
that is active at process restart is finalized from its durable pending outcome
(or `prompt_failed` when it has none), so it never reports as `unknown` while a
record exists.

`unknown` means uncertainty, never proof of non-execution: do not reuse an
operation reference as a retry mechanism (`client_ref_conflict` while the
record is retained; after eviction a reused ref may be admitted again with the
prior outcome unknown). Use one fresh operation reference per logical prompt
and reconcile with `status`.

## Checkpoint gaps

`tail` reports a `retention_gap` when retained history or the event ring
dropped entries before the durable checkpoint: the gap carries the missing
sequence range (`missing.from`/`missing.to`) and a `resync` checkpoint.
`--strict` turns any gap into `retention_gap` with exit 1; without `--strict`,
tail continues from the resync position and reports the gap in the envelope.


## Migration from the removed daemon session route

`gjc daemon session` is removed and no alias is provided. Migrate:

| Removed route | Replacement |
| --- | --- |
| `gjc daemon session list` | `gjc sdk session list` |
| `gjc daemon session inspect <sessionId>` | `gjc sdk session inspect <sessionId>` |
| `gjc daemon session send <sessionId> --text <prompt>` | `gjc sdk session send <sessionId> --text <prompt>` |
| `gjc daemon session tail <sessionId>` | `gjc sdk session tail <sessionId>` |
| raw control/query dispatch | `gjc sdk session raw control|query|global` |

The broker-bound surface replaces the daemon-owned routing: sessions are
resolved through the SDK broker with validated endpoint identity instead of
direct discovery-file reads, and output is versioned and credential-free.

## Exit codes and error envelope

Session verbs exit `0` and keep their existing successful JSON stdout contract,
including when `--json` is absent. **Machine callers must explicitly add
`--json` for machine-readable failures.** Ordinary failures otherwise write
bounded text to stderr only. With `--json`, failure writes exactly one
`gjc.command-error` version 1 envelope and newline to stdout, with empty stderr.
Both modes are limited to 8192 UTF-8 bytes including formatting and newline.
Usage errors exit `2`; operation failures (including unavailable broker/session,
retention gaps and `send --wait` timeouts) exit `1`. A live `session tail` wait
window is a bounded observation rather than an operational failure: it exits `0`
with `terminal: false` and all items observed before the deadline.

The envelope preserves `command`, `error.code`, `category`, `retryability`,
`outcomeCertainty`, allowlisted `references` and evidence-based `nextSteps`, plus
`omittedOptional`, `complete`, `evidence` and `continuation`. Safe fields are
explicitly projected; arbitrary exception messages, request bodies, credentials
and stacks are not public error evidence. Do not infer non-execution from a
nonzero exit or timeout: `wait_timeout` after acceptance means applied work,
whereas `uncertain_after_send` means the outcome is unknown. Preserve session,
operation, idempotency, claim, command and turn references when supplied.
A `busy` refusal from `send` is definite: the prompt was never admitted, so
there is no operation record to reconcile. A `session list` whose scope needs a
Git repository but runs outside one is a usage error with diagnostic
`sdk_scope_requires_repository`.

Error guidance performs no additional probes, status calls, retries, restarts or
kills. Execute an appropriate explicit observation only when the task warrants
it; reconcile before considering replay. `retire` is a proof-bound mutation,
not a generic status check, and requires confirmed intent and actual applicable
proof. Daemon `stop`/`restart` interrupt work; `--force` permits SIGKILL escalation.
Daemon kinds are `telegram`, `discord`, `slack` (default `telegram`); `daemon`
defaults to `status`, and `reload` aliases `restart`. There is no
`gjc daemon restart sdk` recovery command. Never repeat successful mutations
when a multi-target daemon result contains failures.

### Retained error evidence

When essential sanitized reconciliation references do not fit inline, the CLI
may retain them locally, but advertises `evidence.status: "retained"` and a
continuation only after successful publication and read-back verification.
Retrieval is an explicit family-root operation, not an operation retry:

```text
gjc sdk --error-ref <32-lowercase-hex-id> --error-sha256 <64-lowercase-hex> [--error-page <N>] [--error-agent-dir <dir>] [--json]
gjc daemon --error-ref <32-lowercase-hex-id> --error-sha256 <64-lowercase-hex> [--error-page <N>] [--error-agent-dir <dir>] [--json]
```

Use the actual returned argv rather than constructing a locator. Ref and digest
are required together; page defaults to 1 and is a positive decimal safe integer.
Selectors support separate/equals forms; duplicates are invalid. Retrieval is
exclusive with help, operation positionals and operation flags. Scope/page
selectors require retrieval. `--error-agent-dir` is distinct from SDK operation
`--agent-dir`; daemon worker `--agent-dir` is private. Retrieval uses only the
explicit/default root and checks the stored family, never scans other roots.

The store is `<effective-agent-dir>/cli-error-evidence-v1`. Records expire exactly
24 hours after creation, without sliding reads. Expiry refuses retrieval; lazy
cleanup is not a promise of immediate secure erasure. Limits are 64 committed
records, 1 MiB per record and 16 MiB committed aggregate, plus at most one 1 MiB
pending file and one 512-byte lock: at most 66 files and 17 MiB + 512 bytes of
logical payload (filesystem allocation overhead is separate). Unexpired records
are not evicted to make space. POSIX owner-only permissions are verified; an
unsupported secure permission mechanism fails closed. No success/help output
initializes the store and there is no background cleanup service.

Successful retrieval is `gjc.command-error-evidence` version 1 on stdout, exit 0,
with each text/JSON page bounded to 8192 bytes. It means retrieval succeeded, not
that the original operation did. Follow the pinned digest/scope/mode continuation;
reassemble contiguous base64 bytes and verify total length and SHA256 before
UTF-8/JSON decoding or using references. Pages contain immutable retained evidence,
not resampled runtime state.

Disk, permissions, quota, lock contention or verification failure may prevent
retention. The original failure remains nonzero with its original outcome
certainty and retryability: `complete: false`, `evidence.status: "unavailable"`,
and `continuation: null`, with the explicit warning that necessary evidence
could not be retained and **do not blindly retry the original operation**.
Missing essential evidence is not described as optional, and no invented path,
ID, digest or fallback store is advertised. Lossless retrieval is guaranteed only
for successfully published records within their retention lifetime; expiry,
deletion or corruption can make later retrieval unavailable.

These bounds do not paginate successful session/search/spawn/guides results.
Search outside Git retains its successful exit-0 result; observing an unhealthy
daemon is still a successful status operation. Serve preflight errors use the
ordinary failure contract; after relay ownership, protocol framing and termination
remain unchanged, without CLI error envelopes injected into the stream.

## Scoped search (`gjc sdk search`)

`gjc sdk search [--scope repo|pwd|global] [--limit N] [--cursor <token>] [--json]`
lists broker-visible sessions inside one exact scope. The default scope is
`repo`: the identical canonical Git worktree of the invoking directory, never a
path prefix or subtree. `pwd` matches the exact canonical working directory and
`global` covers every broker-visible row.

Every result — table and JSON, populated and empty — carries a scope/status
envelope: the requested scope, the canonical resolved scope, a status
(`populated`, `empty`, `not-in-git-worktree`, `unavailable`), and the
observation time. Running `--scope repo` outside a Git worktree is a successful
empty result (`not-in-git-worktree`, exit 0) and never falls back to `pwd` or
`global`. Broker unavailability keeps the locally resolved scope, exits
non-zero, and stays credential-free. Continuation cursors are frozen: a
continuation that supplies a different scope or anchor fails with
`scope_cursor_mismatch` instead of re-scoping.

Rows are probed only after scope filtering, through broker/router-owned
credential-free attachments, yielding `reachable`, `unreachable`, or `stale`.

Rows also carry Broker-recorded ownership. `role: "master"` marks a session
whose index row records a master role, including the caller's own row.
`spawnedBy: { masterSessionId }` names the master whose `gjc sdk spawn` created
the session, from Broker spawn authority, which keeps the owner after the child
closes. `masterSessionId` is the master's lineage owner id, which can differ
from its current row id after a session switch. `spawnedBy` is omitted when
the Broker has no spawn authority for the session (for example a spawn that
never reached host registration), when recorded authorities disagree, or when
the listed row does not come from the state root the spawned child's host
registered in. Spawn authority is keyed by session id, so this covers a session
id that more than one state root with an unterminated registration claims
(`gjc sdk session list` and `inspect` rows mark it `ambiguous: true`) and a
host in another state root that reuses the id after the child stopped. Search
and snapshot rows carry no ambiguity marker, so a missing `spawnedBy` there
does not say why. The listed row's state root, resolved when the list is
built, is compared with the canonical (symlink-resolved) path the Broker
recorded when the child registered; the recorded spelling is never
re-resolved later, so a symlinked state root that is retargeted afterwards
does not carry the owner to another directory. A spawn authority recorded
without that canonical root (a pre-pin spawn, one whose state root could not be
resolved at registration, or one recorded by an older Broker, including a child
still running across the upgrade) attributes the child to no row. When
the command runs inside a master session's Bash tool, `spawnedBy.self` is
`true` for that master's own children and `false` for another master's; the Bash
tool in a non-master session never passes an inherited owner id through, so
`self` is absent there. `spawnedBy.self` is an advisory, viewer-relative display
hint and grants no permission: neither the Broker nor the session router
compares the caller with the spawning master before `send`, `steer`,
`interrupt`, or `close`. The same fields appear on `gjc sdk session list` and
`gjc sdk session inspect` rows. The `gjc sdk search` table shows them in the
`OWNER` column: `self`, `other`, or `spawned` (no viewer) for spawned children,
`master` for master sessions (`master/self`, `master/other`, or
`master/spawned` when a master was itself spawned), and `-` otherwise. `role`
has no self flag, so the caller's own master row also renders as `master`;
match it against `GJC_SESSION_ID`.

## Read-only broker observation (`gjc sdk diagnostics broker`)

`gjc sdk diagnostics broker [--agent-dir <dir>] [--expected-generation <id>] [--timeout-ms <ms>] [--json]`
observes an already running broker publication. Unlike every other broker
command on this page it never calls `ensureBroker`: it cannot start, ensure,
retire, restart or recover a broker, cannot spawn a host, and writes no error
evidence — not even for malformed input. It answers only from an already-owned
healthy retained publication; a broker that owns no publication reports typed
unavailability instead of acquiring the authority to reply.

Selection is exact. Without `--agent-dir` no alternative root is scanned, and a
replacement publication observed mid-request fails closed rather than
reconnecting. A second observation is a new explicit invocation, never an
automatic retry.

`--timeout-ms` (1..10000, default 2000) is one absolute budget for the whole
observation — the native lease, connect, authentication and the final identity
recheck all draw from it, and expiry outranks a later refusal. It is a **work
budget, not a guaranteed wall-clock return**: the unchanged SDK client close
grace can extend settlement past the budget, and a synchronous kernel read
already in flight is not forcibly cancelled. Expect the observation to stop
doing new work at the deadline, not to return at exactly that instant.

The result is `schema: gjc.broker-observation`, `version: 1`, an `observedAt`
client timestamp, and exactly one of:

- `broker`: `generation` (the broker's publication-incarnation id, fixed at its
  startup — not the endpoint generation and not the package version),
  `build.packageVersion`, `build.buildId` (startup-captured trusted metadata, or
  `null`), and `diagnosticProtocol: 1`.
- `unavailable`: `reason` plus a fixed message keyed by that reason. The reasons
  are exactly `absent`, `stale`, `incompatible`, `authentication_failed`,
  `unsupported`, `generation_mismatch`, `transport_unavailable`, `timeout`,
  `invalid_response` and `unsafe_discovery`. Messages are literals, never
  exception text.

Malformed input is **not** an unavailable reason. Bad argv is a usage error: the
CLI prints the fixed usage block and exits `2` without observing anything, and
the SDK facade rejects the same inputs by throwing a typed options error to the
caller before any observation begins. `invalid_arguments` is that caller-error
surface, not a value the result DTO can carry.

Exit codes are `0` for an observed broker, `1` for typed unavailability, and `2`
for malformed argv. All output stays within 8192 UTF-8 bytes and identifying
fields are never truncated into misleading values. A broker too old to publish a
generation and diagnostic protocol is `unsupported`; compatibility is never
synthesized. The document carries no pid, path, URL, port, token, argv or
environment value.

Observation qualifies on darwin arm64 with Bun 1.4.0 on a local
ownership-enforcing APFS volume, and activates only the fixed package or cached
native artifact — a missing or mismatched artifact is `unsupported`, never
extracted or repaired. It is observation, not signed supply-chain attestation.

## Local-only spawn (`gjc sdk spawn`)

`gjc sdk spawn --cwd <dir> --prompt <task> [--model <selector>] [--profile <name>] [--json]`
creates one task-seeded background child session through the broker. It is
legal only inside a live interactive `gjc --master` session: the command needs
the master's transient capability (threaded through the master session
environment) and the broker verifies it against the live effective master host
before any effect. Spawn is prohibited on MCP, ACP, daemon CLI/raw session CLI,
Telegram, Discord, and Slack surfaces.

Each invocation uses a fresh idempotency identity. One identity produces at
most one child substrate and one seed prompt; repeated requests replay the
stored outcome. A semantically new task requires a new invocation, never a
retry of an old identity. `spawn_in_progress` and `terminal_uncertain` are
honest durable states: inspect with `gjc sdk search` or session status instead
of retrying blindly.

The task text and master capability never persist anywhere in broker state —
no plaintext, hash, or derived verifier appears in the lifecycle ledger, spawn
authority journal, receipts, logs, or output. Spawn output renders only safe
fields: result code, claim id, child session id, substrate kind, and opaque
seed facts.

Close spawned children through the standard `session.close` path; the broker
closes only an exactly re-proven substrate and retains uncertainty on identity
mismatch. Children orphaned by confirmed master loss are reaped after
`sdk.masterOrphanGraceMs` (default 120000 ms, bounded 60000..3600000), with the
orphan clock preserved across broker restarts.
