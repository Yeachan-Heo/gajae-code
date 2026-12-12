# Gajae-Code SDK

For embedding GJC in-process, see [the embedding SDK guide](./sdk-embedding.md).
For a beginner-friendly application development guide (recipes, customization, and surface selection), see [Building applications on the SDK](./sdk-app-guide.md).

<p align="center">
  <img src="../assets/telegram-mobile-hero.png" alt="Gajae Code mobile answers for coding agents hero illustration" width="100%" />
</p>

The SDK exposes a generic action/reply protocol without requiring integrations to scrape the terminal. SDK core owns all managed attachment discovery and credential-bearing clients through `SessionRouter`; Telegram, Discord, Slack, ACP, MCP, and CLI adapters receive only capability-scoped operations and never endpoint credentials.

> Status: the Rust core (`crates/gjc-sdk`) provides the session-local wire protocol and endpoint record. TypeScript SDK core provides Broker lifecycle authority and `SessionRouter` attachment authority. Endpoint records and tokens are internal implementation details, not an external attachment surface.

## Secure-local provider authorization

Trusted local Router attachments use `auth.providers.status`, `auth.status`, `auth.start/read/answer/cancel`, `auth.apiKey.store`, `auth.accounts.list/remove` and `auth.import.discover/apply`, and the provider setup operations `provider.presets.list`, `provider.preset.add`, `provider.custom.add` and `provider.endpoint.get/set` (see [SDK embedding](./sdk-embedding.md#provider-setup-controls)). SDK-owned provider flows retain their slot through actual settlement; cancellation is not credential rollback. Saved credentials and catalog refresh are reported separately. Sensitive replies never enter generic observers or replay retention. An independent user-owned authority signs exact frames for the actual receiving connection with bounded expiry and single-use replay checks; an endpoint token is not an authority grant. Sensitive advertisement requires `secureLocalAuthorityAvailable: true`; omitted or false authority evidence excludes these operations, while ordinary hosting remains available. Invalid and replayed grants remain prohibited; a valid grant refused because the bounded replay fence is full returns `unavailable` and can be retried after live proofs expire. Ordinary native command-result notifications remain observable, but SDK replies, including wrapped and late duplicates, remain private. Managed adapters remain prohibited from these operations.

Authority storage retains POSIX mode/UID checks on POSIX systems. On Windows, identity-fenced native ACL checks require a protected current-process-SID-only DACL with the native trusted-owner policy (current SID or BUILTIN Administrators). A trusted shared SDK directory and each new empty temporary key are secured before secret bytes are written; an existing authority key is verified, never repaired or replaced. Missing ACL or descriptor-identity evidence fails closed without a mode-bit fallback. These local storage guarantees do not authenticate remote adapters or make same-user/privileged filesystem races safe.

After a lost `auth.start` reply, an application granted `auth.status` can recover the requested provider's retained session flow through `flow: {flowId,status,providerSettled}`. This is session-wide operator metadata, not an initiating-client receipt, an ownership token, or a promise that retrying `auth.start` is idempotent. It never includes URLs, challenges, prompts, answers or credentials; `auth.providers.status` remains inventory-only. Reading presentation, answering and cancelling still require their own separately granted operations. `providerSettled:false` can accompany a cancelled or timed-out flow: no new enrollment may take its slot until the actual provider task settles. Superseding the retained flow or retiring its exact-session service invalidates the old recovery selector.

Provider status includes the provider auth catalog entry: `displayName`, `category`, `methods` (`signIn`, `apiKey`, `endpoint`, `external`, `keyless`) and `desktopHidden?`. Status lists every catalog provider, including local servers that are not running. `canEnroll` requires a sign-in method and `canStoreApiKey` a key method, so providers that never read a stored key (for example `openai-codex` or `amazon-bedrock`) refuse `auth.apiKey.store`; an extension that registers sign-in under a built-in key-only id keeps enrollment. A flow prompt is `{id, message, placeholder?, allowEmpty, kind, fallback?}`: `kind` is `secret`, `email`, `code`, `url` or `text` (`secret` when the provider declares none or an unknown kind), and `fallback: true` marks the optional pasted-code alternative to a browser callback still being awaited. Only `secret` and `code` answers are treated as credentials for redaction and URL checks, so an enterprise domain or email can appear in later provider URLs. Built-in providers' prompt text, `instructions` and latest `progress` pass through with every known secret and credential answer redacted, then bounded; device-code flows pass only `Enter code: <code>`. Extension providers' prompts get the fixed label "Enter the authorization answer supplied by the provider" and no progress. A failed flow reports `errorCode` (`invalid_key`, `network`, `timeout`, `provider_rejected`, `cancelled`, `unsafe_url`, `unknown`) with one fixed `error` text per code; provider exception text never crosses. A keyless local server (`methods.keyless`) completes as `stored` even when no credential was saved. `auth.apiKey.store` checks the key against the provider's models endpoint when `methods.apiKey.validates`, and fails before anything is stored with `invalid_key` (HTTP 401/403, or a key the request header cannot carry, such as one with a zero-width space or another character outside Latin-1, refused without a request), `network` (no response), `timeout`, or `provider_unavailable` (any other status, such as 429 or 5xx, or a body that is not a model list). It replaces the provider's credentials, sign-ins included. Stores and completed sign-ins refresh that provider's models `online-if-uncached`.

`auth.accounts.list({provider})` (Q50) returns the provider's stored accounts as `[{id, kind: "api_key" | "oauth", label, active}]`; the label is an email, an organization or `API key …last4`, never a secret, and `active: false` marks a row taken out of use. `auth.accounts.remove({provider, accountId})` (C85) deletes that one row from the local credential store and returns `{provider, accountId, removed: true, catalogRefreshed}`. An account held by an auth broker is refused with `broker_managed` ("This account is managed by the credential broker; remove it on the broker host.") and nothing changes, pins included, as with `gjc accounts logout`. A persistent pin naming the row is cleared first: if that settings write fails the account is left intact and the request can be retried, so no pin is left pointing at a removed row. A numeric `id:` pin is cleared only when it was persisted for the active credential store; a pin bound to another store is kept. `auth.import.discover({})` (C86) is a control, not a query, because it reads other tools' credential stores (Claude Code, Codex, Kiro CLI) and on macOS may read the Claude Code keychain entry: call it only on an explicit user action. It returns `[{id, provider, origin, label, kind, expired?}]` with no credential payload; ids are valid until the next discovery. A discovered key is not offered for a provider that never reads a stored key (a Codex `OPENAI_API_KEY` under `openai-codex`). Discovery runs one at a time, is bounded (30 s by default), and runs outside the authorization slot, so a keychain dialog does not hold other operations busy. On timeout or close the discovery is aborted (the keychain `security` process is killed) and joined; a new discovery returns `busy` until the previous one has actually stopped. `auth.import.apply({ids})` (C87) imports each selected credential only where its provider has none and reports `imported`, `skipped-existing`, `invalid`, `unsupported` or `failed` per id. A provider with any stored credential row, disabled ones included, is `skipped-existing`: an import never updates or replaces an existing credential, even for the same account. The credential store checks for rows in the same transaction as the insert (on a broker, in the broker's transaction), so a row another client adds first is never overwritten. An auth broker too old to make that check reports `unsupported` instead of importing. Account removal and import apply share the authorization slot and return `busy` beside an active flow or another mutation.

## Managed user Bash and Python operators

`operator.execute({text})` accepts `!`/`!!` Bash or `$`/`$$` Python immediately and returns an exact execution ID. Doubled prefixes exclude output from main context. `operator.read({operationId,cursor?})` provides bounded output and streamed cursor deltas; snapshots advertise `controls.cancel` only while that exact operation still owns cancellable admission. `operator.cancel` uses an invocation-owned signal and stays nonterminal until the native executor actually settles; unrelated work is not cancelled. Admitted Python completion survives identity-preserving maintenance while successor/history fences remain intact. No permanently effectless `operator.background` operation is installed. The existing real `bash.background` still folds the current managed foreground tool; direct user operators do not claim that capability.

## Owner-scoped activity and MCP resources

Trusted factory bindings install activity and MCP operations independently only when the corresponding resource exists. `activity.snapshot/detail` return opaque exact-generation targets and supported per-row capabilities for owned jobs, tasks and cron schedules. `activity.cancel/pause/resume/delete` invoke existing resource control paths. `activity.acknowledge` requires a single-use snapshot reference and its captured failure revision; changed or unseen failures cannot be cleared. `mcp.snapshot/suspend/resume/reconnect` use the session's exact manager/configuration generation and existing native admission/cleanup. No raw manager handle or remote configuration is accepted. `cleanup:not_certified` never certifies remote-process cleanup or publication settlement.

## Frozen-context side conversations

`btw.open`, `btw.submit`, `btw.read`, `btw.cancel` and `btw.close` own a frozen native model/context scope and completed private conversation history without adding turns to the main transcript. Public questions, history, final replies and streamed deltas are credential/path-redacted before retention; safe deltas may buffer unfinished sensitive tokens instead of preserving provider chunk boundaries. Before each question admission, a fresh storage-only credential snapshot augments the original and prior-turn protected values, so supported credential rotations do not expose new or previously used keys. Snapshot failure rejects admission before retaining a public question or starting provider work. Opening snapshots storage without resolving a provider key or refreshing OAuth; reads perform neither credential lookups nor provider work. After the native executor's existing key resolution (including OAuth refresh or derived/non-stored keys), a trusted in-process binding adds the exact resolved key and any canonical structured-key token before any provider stream or final text can be retained publicly. This binding is never serialized or exposed as client authority; failed or cancelled binding cannot start a provider, and actual preflight settlement remains owned by the native turn. Retention is bounded to 256 chunks / 32,768 UTF-16 units with opaque cursor recovery. Exact cancellation and retirement retain admission until the actual provider iterator joins. Turns report `cleanup:"pending"|"settled"|"unknown_effect"`; uncertified cleanup reports `status:"unknown_effect"` and poisons same-identity retries across controller recreation. Identity-preserving compaction does not discard admitted completion or clear poison. Existing stateless `btw.ask` remains unchanged.

## Bounded frozen working-tree diffs

NUL-delimited status paths are validated from bounded raw bytes, including both rename endpoints. Invalid UTF-8 rows are withheld with empty bodies and never used as filesystem/Git arguments; valid replacement-character filenames and neighboring rows remain readable with independent frozen UUID refs. The exact case-insensitive `secrets.json` component is sensitive; `secrets.json.txt` is not.

`diff.scopes({})` exposes only the working-tree scope; `diff.summary({scope:"working-tree"})` freezes staged, unstaged and untracked rows and returns opaque references for `diff.file({ref})`. Legacy Q06–Q08 use the same SDK-owned reader. Admission remains owned until the actual Git/read subprocess settles, including cancellation and service retirement. Limits are 100 files, 32,000 UTF-8 bytes per patch, 1 MiB response, 4 MiB command output, 16 MiB raw reads and a 10-second deadline. Stored credentials are redacted before truncation; sensitive files, escaping paths and symlink bodies are withheld, and external drivers/textconv are disabled. Generic secret detection remains best effort. No branch/range scope or submodule-content traversal is advertised; dirty-submodule-only markers may be omitted.
## Scoped model and configuration preferences

Through the session Router, `model.roles.get` observes configured/effective task roles, `model.role.set` sets or clears a session-owned role, and `model.select` / `model.profile.select` select native session or global defaults. `config.write` supports session, global and project scopes. Project writes report `applied:false, application:"next-session"`; publication is not an engine reload. Session overrides retire only while their exact ownership token remains intact, preserving newer foreign writes. An indeterminate atomic durable write reports redacted `durability:"unknown", application:"recovery-required"`, not a definite failure or successful application. Existing `model.set` and `config.patch` retain their contracts.
## Session-local control lifetime

Use fresh controls after native transition settlement; previously returned views and opaque references remain retired. SDK invalidation never vetoes native cwd moves or session-transition cleanup. Cached control views renew after context clear, authorized native cwd/transcript moves, or committed native logical-session cleanup, including cold forks. Before-move callbacks retire old views; fresh controls remain retryably unavailable until the native exclusive writer and all callbacks settle. Only actual native commit or restored-predecessor abort evidence authorizes a new relocation checkpoint, never the cwd counter alone. Observed unauthorized owner mismatch remains permanently rejected, even after restoration or later cleanup. Canonical native logical-session cleanup can establish a new binding after native settlement; generation changes alone cannot authorize identity changes. Native precommit reentry remains rejected before nested move/abort callbacks. Existing factory-resource ownership and native executor/unknown-effect cleanup admission barriers remain unchanged; view retirement and relocation grant no new capabilities.

Side open/submit preserve typed native `unknown_effect` and `redaction_failed` errors and explicit safe availability failures. Arbitrary dependency messages, including known-error phrases or forged code fields, remain generic `internal` failures. Cancel/close and Q46/streaming contracts are unchanged.
The full `diff.scopes`/`diff.summary`/`diff.file` family is prohibited through Telegram/Discord/Slack/MCP/ACP and machine-only through daemon CLI; Q47 metadata is intentionally grouped, not a claimed path leak. Native full-working-tree observations retain explicit truncation. Legacy Q06–Q08 remain generic-safe and use the same engine's tracked-unstaged selection before body reads, reject incomplete snapshots with `diff_too_large`, and contain credential-store failures behind fixed `git_failure` diagnostics.

## Same-session prompt revisions and exact-entry forks

`SessionLifecycleService.revise` uses actor-scoped request keys and Broker lifecycle authority, never direct endpoint control authority. An edit selects a persisted user `entryId` in the active branch and submits replacement `body` and optional validated canonical `images` through the native prompt engine; image-only edits are supported. Sibling history and session identity remain intact. `action:"select"` accepts only `sessionId` and an answered user `entryId`, navigating to that retained revision's remembered continuation without provider work. Selection returns `selected:true, status:"selected", leafEntryId`; completed edits return the accepted replacement/assistant entry IDs. Concurrent identity/history advancement, busy work and cancellation are explicitly fenced. `session.fork` remains a separate new-session operation: omitted `sourceEntryId` copies the current branch, null forks the root, and an exact string copies inclusive ancestry through that entry.



## Exact local session views

Trusted local hosts can persist `captureSessionView(session)`, exported by the SDK, as `{ sessionId, leafEntryId }`. `leafEntryId` is an exact transcript entry or `null` for the empty root. Transcript flushing does not persist this runtime cursor; cold opening otherwise selects the latest appended entry.

After independently authorizing and opening the existing transcript, call `await restoreSessionView(session, savedView)` before publishing its history. The descriptor grants no file-opening or remote-control authority. Restore preserves the transcript and session identity, bypasses navigation hooks and summarization, and never issues a provider request or selects an inferred replacement branch. Missing entries or mismatched identities fail with `SdkRevisionError("resource_gone")`; unsettled work fails with `"busy"`. Invalid descriptors fail with `"invalid_input"`. Asynchronous context restoration is identity-fenced; failures roll back only operation-owned unchanged state and report `rollbackFailed` when rollback itself fails. Persist updated views at settled mutation boundaries, not during streaming.

## External attachment policy

External and managed integrations attach through SDK-core surfaces only:

- lifecycle mutations use `SessionLifecycleService` and the Broker lifecycle ledger;
- read-only uncertain-create reconciliation uses the public `session.lookup` lifecycle operation with the original request key and target;
- live session controls use opaque `SessionAttachment` capabilities issued by `SessionRouter`;
- endpoint URL/token discovery, raw WebSocket relays, and `gjc sdk serve` are not public attachment mechanisms;
- lifecycle-equivalent per-session controls are prohibited on Telegram, Discord, Slack, ACP, MCP, and daemon CLI adapters.

For terminal-side session operation, use the broker-bound [SDK session CLI](./sdk-session-cli.md):
`gjc sdk session list|inspect|send|status|tail|close|retire` plus the explicit `raw`
`control|query|global` hatch. The CLI resolves the exact attachment through SDK
core and emits credential-free JSON on success. Add `--json` explicitly for
machine failures; default ordinary failures are text on stderr, not JSON stdout.

### ACP temporary sessions

ACP clients can request an in-memory conversation with `session/new` metadata
`{"_meta":{"gjc":{"ephemeral":true}}}` alongside the usual `cwd` and `mcpServers`.
First require `initialize` response `_meta.gjc.ephemeralSessions === true`; older
ACP servers can ignore unknown metadata, so clients must not send a temporary
request to a server that does not explicitly advertise this extension.

The adapter additionally checks broker support on the same connection before
creation. Unsupported brokers or unverified custom host commands fail with
`ephemeral_unsupported`; there is no fallback to a saved session. Omitted or
false metadata retains ordinary creation, and non-boolean values are rejected.

Temporary sessions keep their transcript in memory, are excluded from session
list results, and cannot be publicly loaded or resumed, even while attached.
This includes `session.list` with `resolveSessionId` and `sdk serve --session <id>`;
no request field can opt into discovering or attaching a temporary session.
The creating client can continue prompting and close the session normally.
This is a transcript persistence guarantee, not a guarantee of zero disk
activity: lifecycle/index metadata, tool-created files, and provider-side logs
are outside it.

**Recovery and error handling.** Initial attachment works for temporary sessions.
Internal transport recovery is allowed: after a transient network or connection drop,
the ACP agent that created the temporary session may reattach using its in-process
Router and attachment state, with no session.list lookup and no wire-visible flag.
If reattachment is impossible (host gone, or agent has no in-process state),
recovery fails with a typed `ephemeral_session_unrecoverable` error. This error is
delivered to any waiting prompt and to idle sessions when they receive a new prompt.
An earlier transport teardown must not replace this error with `connection_closed`.
Public APIs (session.list, load, resume, serve --session) must never expose
a temporary session, even during recovery.

### External permission approvals

Machine SDK integrations with native SDK-only or broker-backed session hosts can explicitly enable a session-owned approval channel with
`permission.channel.set`, poll `permission.requests.list`, and submit an offered
option through `permission.respond`, including a rejection comment. The channel
reuses the existing permission gate and exposes tool input/path evidence without
requiring a persistent reverse permission provider. Local controllers can use the
daemon CLI raw control/query hatch. See the [approval contract and CLI
examples](./sdk-session-cli.md#external-tool-permission-approvals) for bounds,
policy precedence, lifecycle cancellation and security requirements. This does
not change which tools require approval or expose these operations to model-facing
adapters.

### Public CLI discovery and recovery

Use `gjc sdk --help` or deepest local help such as
`gjc sdk session raw query --help --json` and `gjc daemon reload --help`.
Help covers only public paths and immediate children, never worker-only actions
or flags. `--help-section overview|usage|children|arguments|options|examples|recovery`
and `--help-page <N>` select bounded static pages; follow `next.argv` with its
`--help-revision <sha256>` and mode intact. `-h` is accepted, `--help=json` is not.
Selectors require actual help, valid positive decimal pages and no duplicates.
Help is inert and never initializes runtime services or storage.

Ordinary errors use `gjc.command-error` version 1: with `--json`, one stdout
JSON envelope and empty stderr; otherwise stderr text. Help, errors and explicit
error-evidence pages are bounded to 8192 UTF-8 bytes including newline. Existing
successful result shapes and serve frames after relay ownership are unchanged.
Do not treat a timeout as proof that work was not applied; preserve returned
references and reconcile rather than blindly replaying a mutation.

Oversized essential sanitized error evidence may be retained for exactly 24
hours in `<effective-agent-dir>/cli-error-evidence-v1`: 64 committed records,
1 MiB each, 16 MiB committed aggregate, with one additional pending file up to
1 MiB and a lock up to 4096 bytes. Follow a verified continuation using
`gjc sdk` or `gjc daemon` with `--error-ref <id> --error-sha256 <digest>`, optional
`--error-page <N> --error-agent-dir <dir>`, and `--json` for machine output.
Retrieval is root-only, exclusive with help/operations, and never searches other
roots or replays the original operation. Reconstruct contiguous base64 fragments
and verify length/digest before decoding; fragments are not executable commands.
Publication failure reports incomplete/unavailable evidence and no continuation,
not fabricated recovery. Availability is conditional on successful publication
and the retention lifetime, not a promise to overcome disk failure or deletion.

Recovery hints perform no extra probes or automatic recovery. Daemon targets are
`telegram`, `discord`, `slack`, not the SDK broker: never suggest
`gjc daemon restart sdk`. `reload` aliases `restart`; stop/restart interrupt work
and `--force` permits hard-kill escalation. Session retirement requires actual
proof and confirmed intent, not merely an uncertain result. See the
[full help, error and evidence contract](./sdk-session-cli.md#command-local-help).

## Migration from removed external transports

The retired `--mode rpc`, `rpc-ui` and `bridge` transports have no replacement
wire client. The existing `gjc sdk serve` relay remains discoverable CLI tooling,
not an external SDK attachment API. Process-isolated controllers use Coordinator
MCP, `gjc sdk session`, or a configured managed adapter. In-process applications
use the [embedding SDK](./sdk-embedding.md).

## External-agent SDK skills

The generated `sdk-skills/` bundle provides host-neutral guidance for scripts
that invoke the broker-bound session CLI. It is intentionally separate from
GJC's four internal workflow skills, the coordinator MCP plugin, and the SDK MCP
adapter. Its TypeScript and Python templates do not discover endpoints or create
transport clients.

The bundle owns exactly six files:

- `manifest.json`
- `gjc-sdk-discover/SKILL.md`
- `gjc-sdk-operate/SKILL.md`
- `gjc-sdk-author/SKILL.md`
- `gjc-sdk-author/templates/direct-sdk.ts`
- `gjc-sdk-author/templates/direct-sdk.py`

Regenerate with `bun run generate-sdk-skills`; CI checks byte-for-byte content
and rejects unexpected files with `bun run check:sdk-skills`.

### Bundle format version

`manifest.json` is the versioned root of the on-disk bundle contract. It
identifies `formatVersion` (currently `1`) and the exact relative file closure
that regeneration owns. Consumers must treat a bundle whose manifest is missing,
malformed, or declares an unsupported version as unreadable and fail closed. The
skill prompts are authored as static Markdown sources under
`scripts/gjc-sdk-skills/prompts/`; the generator copies them verbatim and
`check:sdk-skills` proves the committed bundle matches the generated artifacts.

### Trust boundary

The templates invoke only the broker-bound CLI. `SessionRouter` keeps endpoint
resolution, credentials, SDK clients, replay, reconnect, and rotation inside SDK
core. The templates' fixed allowlists and nonce-bound approval are trusted-local
procedural safeguards, not capability isolation; lifecycle and attachment
authority remain enforced by Broker and Router.

No renderer-grade cross-process event stream is exposed to external scripts.
Use managed adapters or Coordinator MCP for event-driven orchestration; see the
[RPC-to-SDK v3 parity audit](./sdk-rpc-parity-audit.md) for remaining gaps.

## Architecture

```
Broker lifecycle → Session runtime endpoint → SessionRouter → opaque adapter capability
```

The Broker is the sole lifecycle executor and durable terminal authority. `SessionRouter` is the sole credential-bearing external attachment manager. Provider supervisors own only provider transport and presentation state.

- **One endpoint per top-level session.** Each top-level session runs its own loopback WebSocket server. Subagents do not host endpoints. The Broker index is the authoritative live-session catalog, and `SessionRouter` multiplexes managed provider attachments across indexed sessions.
- **Hosted by default.** SDK hosting is independent of notification configuration. Set `GJC_SDK_DISABLE=1` to opt out of hosting for a top-level session.
- **Notification delivery is optional.** Configure and enable a managed notification adapter only when remote delivery is needed; the SDK endpoint remains available without one.
- **Managed integrations use opaque attachments.** Telegram, Discord, Slack, ACP, MCP, and CLI adapters compose SDK-core services; they do not discover endpoint files or receive URL/token credentials.
- **Zero wire-protocol change.** New transports do not require changes to `crates/gjc-sdk` or the JSON protocol.
- **tmux-agnostic.** The endpoint behaves identically with or without tmux.

## Internal endpoint publication

A running session publishes an implementation-private credential record for Broker resolution. `SessionRouter` is the sole consumer of the resolved URL/token pair and the sole owner of per-session SDK clients, replay, reconnect, rotation, prepared activation, and opaque attachment capabilities.

The record path, schema, credential transport, and handshake are not public client contracts. ACP, MCP, Coordinator, CLI, provider daemons, extensions, and integrations must use Router-issued attachments or Broker lifecycle services; they must not scan state roots, parse discovery files, retain endpoint credentials, or open raw per-session WebSockets. Broker and Router validate process identity, endpoint generation, incarnation, and file integrity before attachment, and fail closed on stale or uncertain state.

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

The Broker admits at most **four hosted children per root parent**. Its serialized
durable claim reserves a slot before launch or seed, including starting children
without a registered endpoint. Idle, uncertain and closing hosts retain slots
across Broker restart; finishing a turn does not free one. Capacity rejection
names the cap and instructs the caller to close a child and wait for confirmed
host release. Proven close, including close after failed context installation,
releases a reusable slot. Same-key replay does not consume another slot. Nested
enrollment remains disabled, so the enrolled top-level parent is the root.

The parent launch path inherits only an explicit platform environment allowlist,
not Broker provider keys, auth-broker tokens or arbitrary environment values.
The child starts with an inherited-context-required barrier: controls other than
close and local turns are denied until installation. A private, signed, single-use
frame binds the child session, connection lease and parent grant epoch. The child
also checks its pinned model, agent directory and credential-store fingerprint.
No API keys or OAuth credentials are sent in this frame, launch request or public
spawn receipt. Private frames are excluded from request observers and replay.

Only independently discoverable persisted authentication is supported. Runtime
keys, credential selectors/preferences, command-backed keys, injected auth and
client-backed permission/tool authority fail closed with an actionable refusal.
Child credential lookup is restricted to the inherited provider and persisted
store; it cannot fall back to environment or runtime keys. The inherited tool
allowlist is immutable at execution, including nested tool dispatch. Read-only,
restricted or plan parents narrow children to `read`, `find` and `search`; changing
child mode or tool discovery cannot lift that ceiling. Nested hosted enrollment
is not enabled in this phase.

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
the service. Eligible top-level interactive CLI sessions with an SDK host and
owned async job manager bind one internal service to the current session. Its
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
the invocation-only `--allow-persisted-children` switch, but it is intentionally
hidden from help/catalogs until hosted children are usable. Environment,
settings and spawn payloads cannot grant consent. Consent does not bypass Broker
ownership, policy, context or capacity checks. Print/ACP consent remains deferred.

The discoverable `subsession` tool is limited to eligible interactive CLI
parents using the SDK WebSocket host, persisted credentials and the CLI's own
store and identity-registration extension. No service is offered through the
notification adapter, to nested sessions, or outside the parent's tool selection.
The grant rechecks live credentials and policy at spawn. The child cannot use
`subsession` recursively. Runtime keys, credential selectors, custom tool
registrations and unsupported authority overrides are not transferable.

`spawn` takes a prompt and optional label. Keep the returned `handle` and
`initialTurn` together. `prompt` returns a new turn; `steer` targets an exact
turn. `read` pages the transcript or returns one specified result, `wait` times
out without cancelling, `cancel` requires explicit `turn` or `session` scope,
and `list` pages only this parent's records. A new tool call is not a replay:
after uncertain delivery, reconcile rather than spawning again.

This is additive internal wire only, not a public operation/schema or wire-version
change. The native positive path depends on #8378 (`parent_capability_verify_v1`
and `inherited_context_install_v1`); an older native host fails closed. The scoped
abort uses the existing control envelope, not a new native frame. The
current tests distinguish real loopback transport and AgentSession tool
guards/run cancellation from injected substrate/provider fixtures; they are not separate-host
provider acceptance evidence.

### Internal broker launch isolation

When the SDK starts its default internal broker or session host from the published TypeScript source, GJC uses a fixed Bun launch policy: `--no-env-file`, a product-owned empty `bunfig.toml`, absolute product entrypoint paths, and no inherited `BUN_OPTIONS` or mutable compiled-mode markers. The broker bootstraps from the product SDK directory rather than the caller project; a session host still runs with the lifecycle-authorized workspace as its process cwd.

This boundary prevents a child from newly loading caller-cwd or user-global Bun preload/dotenv policy. It cannot determine how a value already present in the parent environment was originally loaded, so ordinary provider/GJC environment values remain inherited. Default internal children, including compiled self-spawns, remove inherited `BUN_OPTIONS` so parent eval/test/inspect/debug/runtime options cannot be replayed into a detached child. Compiled binaries otherwise retain their existing self-spawn command contract, corroborated by a dedicated embedded marker and exact anchored Bun virtual-filesystem identity. The explicit `GJC_SDK_SESSION_COMMAND` session-host override remains a trusted legacy operator boundary and is not parsed as a shell-safe general command API. There is no broker-command override.

Broker and per-session discovery tokens remain in their authoritative private discovery files for SDK-core resolution. Launch errors, logs, and diagnostics redact those tokens and never include the child environment or isolation configuration contents.

### Recovering legacy broker locks

Broker lock records written before host qualification do not identify which machine created them. A machine cannot safely infer that such a lock belongs to it from a locally absent or reused PID when the agent directory is shared. GJC therefore refuses to reclaim a host-unqualified lock automatically; the error links here rather than treating an unverifiable owner as dead.

For a legacy lock that blocks startup, recover it only after confirming that every GJC broker using the same agent directory has stopped on every host that can access that directory:

1. Stop the GJC processes or supervisor services that can start the broker on each host using that agent directory. Do not proceed while any broker may still be serving sessions or renewing discovery.
2. Copy `sdk/broker.lock` and `sdk/broker.json` to a backup location outside the agent directory. Preserve the originals until startup and session state have been checked.
3. Move both `sdk/broker.lock` and `sdk/broker.json` out of the `sdk` directory. Do not use this procedure for a host-qualified lock or while any host may still be running a broker.
4. Start one GJC process using the agent directory and verify broker startup before restarting other clients or supervisors.

This procedure is a one-time operator migration for old host-unqualified records, not a way to take over a lock from a running broker. If all brokers cannot be stopped or the record already contains a host identity, preserve the lock and investigate the owning host instead.

## Internal protocol

The following frame shapes are SDK-core implementation details for maintainers.
External integrations must not construct these frames, attach to session
transports, or receive endpoint credentials; use a Router-issued attachment, the
broker-bound CLI, or Coordinator MCP instead.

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

- `id` is an opaque, transient presentation/action ID. It is the **only** authority accepted by generic `reply.id` through the current Router-issued attachment. It is not a durable workflow ID.
- `workflowGateId?: string` is optional, additive SDK v3 correlation metadata, present only for the active presentation of a durable workflow gate. When present, it equals that gate's Q12 `gate_id`. Its public correlation key is `(sessionId, workflowGateId)` on the current Router-issued attachment; it never authorizes generic `reply`.
- `kind: "ask"` is answerable in interactive/TUI and SDK workflow-gate sessions. `kind: "idle"` is notify-only and ephemeral (not replayed to attachments that start later). Ordinary asks and idle frames omit `workflowGateId`.
- `recommendedIndex?: number` is optional, zero-based display metadata for `options`. Clients must validate that it is an in-range integer and ignore malformed values. Raw option labels and reply indices remain authoritative; never decorate submitted answers or infer a recommendation from position. The additive field is wire-compatible, but Rust consumers constructing the public `ActionNeeded` struct by literal must provide `recommended_index: None` when no recommendation exists.
- This corrects the pre-v3 documentation invariant that `action_needed.id == gate_id`: they are deliberately different values. Clients must not preserve that invariant, infer a relationship from question/options/order, or retain private route, claim, receipt, epoch, token, or endpoint-generation maps.

`action_resolved` — a pending action is now terminal and **non-repliable**:

```json
{ "type": "action_resolved", "id": "act_9e31", "resolvedBy": "local" }
```

`resolvedBy` is `local` (a local/direct control retired the presentation), `client` (a remote generic reply won), or `timeout`.

`reply_rejected` — sent only to the client whose reply failed:

```json
{ "type": "reply_rejected", "id": "act_9e31", "reason": "already_answered" }
```

Reasons: `already_answered`, `unknown_action`, `invalid_answer`,
`resolver_unavailable`, `idempotency_conflict`, `unauthorized`.

Live tool content on both the broker-created bus host and SDK-only host uses
`{type:"event", kind:"tool_execution_start"|"tool_execution_update"|"tool_execution_end", payload:{event_type,event}}`.
Prompt owners receive their command/turn correlation. Any other connection that
negotiates `turn_stream` receives an uncorrelated copy, including turns typed in the
host's terminal; an owner that also negotiated it receives no duplicate.
`session_host_observer_v1` does not gate delivery: it only marks the connection as
a non-demanding observer, so it does not keep a detached host alive. ACP attaches
with `turn_stream` alone and stays demanding; notification daemons send both.
On the internal wire, `hello` or `event_replay.capabilities` declares these opt-ins
on the authenticated connection; replay negotiation merges with existing caps.
Capabilities do not confer lifecycle or session identity authority.
Tool updates carry cumulative `partialResult` snapshots, not append-only deltas;
replace the prior snapshot. The end frame's `result` is authoritative, including
when it differs from the last update. These content frames are best-effort and
not retained in lifecycle replay. A replay acknowledgement without content is
not evidence that a running tool produced no output.

`bash_folded` — a foreground bash wait left the foreground and became a background job. Emitted once per fold into the replayable session event ring (so late-connecting clients receive it on `event_replay`), with `generic_safe` adapter disposition:

```json
{ "type": "bash_folded", "sessionId": "sess-1", "jobId": "bg_3", "generation": "bg_3:1", "reason": "steer" }
```

- `reason` is `steer` (a user steer arrived while the command had run past the 2 s grace window), `chord` (the `app.tool.backgroundFold` keybinding), `timer` (`bash.autoBackground`), or `sdk_control` (the `bash.background` control).
- A replayed frame may describe a job that has since finished. `runtime.jobs.list` is the source of truth: each running/recent job carries `metadata.backgrounded` and, whenever it is `true` because of a fold, `metadata.foldReason` with the same values. The `bash.background` control (C52) returns `{ backgrounded: true, jobId }` on a fresh fold, `already_backgrounded` when no wait is foldable but a running job of this session was already folded (by steer, chord, timer, or a prior control call), `no_active_bash` when nothing is running or foldable, and `not_foldable` when a live wait refused the fold.
- A `turn.steer` that folds a running bash behaves exactly like a TUI steer: the steer is consumed by the same turn at the tool boundary immediately after the fold result; `turn.steer_status` is unchanged.

The frames above are the internal transport contract implemented by SDK-core attachments. Managed adapters may receive optional server → client frames they can render or ignore: `identity_header` (one-time per-session repo/branch/machine header; Telegram topic-capable sessions additionally carry `telegramTopicsEnabled`), `context_update` (last message, task, goal, token usage, model, diff), `turn_stream` (live/finalized turn output), `image_attachment` (agent-produced images), `activity` (busy/idle, drives the typing indicator), `inbound_ack` (delivery state of an injected user message), `session_closed` (endpoint teardown; threaded adapters may delete/archive the remote conversation), `config_update` (current verbosity/redact), `hello` (server capability/version), `awaiting_input` (a foreground `bash` command printed a browser sign-in or device-code prompt and went quiet; carries only `toolCallId`, `toolName`, and `kind` — `browser_auth` or `device_code` — never the URL, code, command, or output; delivered live only to clients that advertise the `awaiting_input_v1` capability and never retained for `event_replay`; a notice detected while notification policy is provisional is held and delivered on activation if the command is still running), and `pong`.

### Internal inbound frames

SDK core creates inbound frames only after Router attachment checks. External
integrations must not construct or persist them. Managed adapters use their
opaque `SessionAttachment`, and process-isolated scripts use `gjc sdk session`;
neither path receives transport credentials.

## Model catalog query (Q10)

The SDK exposes the model catalog through the paged Q10 registry query. `Q10`,
`models.list/current`, `models.list`, and `models.current` are exact aliases:
each returns the same paged registry array, not a current-model singleton or a
filtered list. Continue using the returned cursor until `page.complete` is
true.

Each row preserves the five legacy fields (`provider`, `id`, `name`,
`contextWindow`, and `maxTokens`) and additively includes `reasoning`,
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

`thinking.validLevels` is always present and starts with `"off"`; it is the
canonical menu for `model.set` and never contains `"inherit"`. For a
non-reasoning model it is exactly `["off"]`. Successful reasoning rows always
include `minLevel`, `maxLevel`, and `mode`; only `defaultLevel` and raw `levels`
are optional. Raw `levels` deliberately keeps its descriptor order and
duplicates, while `validLevels` is the canonical, deduplicated menu clients
should render. `"inherit"` is a current-state readback value only and is rejected
as a `model.set` input.

Malformed reasoning descriptors are not client-recoverable catalog data. The
query returns the SDK's safe `internal` error rather than exposing a partially
formed row or descriptor details.
### Model profiles as synthetic models (`gajae-code/<profile>`)

The Q10 catalog also exposes model profiles as logical synthetic models under
the reserved provider namespace `gajae-code`, e.g. `gajae-code/codex-eco`.
These rows let clients (such as ACP model pickers) offer presets like ordinary
models without provider-specific metadata:

```json
{
  "provider": "gajae-code",
  "id": "codex-eco",
  "name": "Codex Eco",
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
- Synthetic rows are **availability-filtered**: only profiles whose required and
  alternative providers have usable stored credentials are listed. The profile
  id suffix is parsed losslessly after the first namespace slash, so profile ids
  containing additional slashes or punctuation round-trip exactly.
- `contextWindow`/`maxTokens` mirror the profile's resolvable default model when
  available and otherwise fall back to the shared unknown-model constants
  (222222 / 8888); the profile's real default model remains authoritative.
- Synthetic rows are non-reasoning with `validLevels: ["off"]`: a `model.set`
  on a synthetic id with any thinking level other than `off` is rejected with
  `invalid_input`, and only an absent or `off` level is forwarded as a session
  override.
- **Current-state semantics:** while a profile is active for the session, exactly
  the synthetic row carries `current: true` with `currentThinkingLevel:
  "inherit"`, and the underlying concrete row is not marked current. A persisted
  `modelProfile.default` alone (without an in-session active marker) never
  creates a synthetic current row. Selecting a concrete `provider/model` clears
  the active marker and restores concrete current semantics.
- **Selecting a synthetic profile is session-scoped.** `model.set` with
  `gajae-code/<profile>` activates the full profile in the live session without
  writing `modelProfile.default`, `modelRoles`, or
  `task.agentModelOverrides`. Persisting a profile remains an explicit TUI
  choice (`/model` → default), mirroring `gjc --mpreset <profile> --default`.
  Unknown or ambiguous synthetic ids fail with `invalid_input`; missing profile
  credentials fail with the existing authentication-required error.
- `gajae-code` is **reserved**: a user-defined `models.yml` provider of the same
  name disables the synthetic facade (rows are omitted and synthetic selection
  is rejected) rather than being silently shadowed. Q27 (`models.profiles.list`)
  remains the full profile catalog with explicit `available` status; Q10 is the
  availability-aware facade for client selection.
`config.patch` rejects `modelProfile.default` and the internal
`modelProfile.ownership` record before writing any part of the patch. Use the
profile-selection controls instead: the default projection and its versioned
owner must be committed together, not patched independently.

`config.patch` mutations are serialized through the same session admission
boundary as profile activation and default-model selection, so a patch racing
a synthetic `gajae-code/*` selection (or another patch) is applied in a
deterministic order and is never lost or clobbered by an activation rollback.
The cost is the same as `model.set`: an external `config.patch` queues behind
any in-flight prompt admission rather than applying mid-turn.

## Prompt acceptance, termination, and reconciliation (Q26)

`runtime.capabilities.promptTerminalOutcomeVersion` is `1` when this contract is available. Its normalized TypeScript terminal outcome is:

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

`providerDiagnostic` is an optional, purely additive classification of *why* the
provider refused, so a caller can distinguish an auth rejection from a rate
limit or an upstream outage without parsing text. It is minted only by a
provider adapter from structured provider metadata (an SDK HTTP error or an
explicit SSE protocol error envelope); message text, response headers, request
IDs and the legacy heuristic HTTP status never produce one. `httpStatus` is an
integer in `400..599` and is absent for an error delivered inside an HTTP 200
stream. `code` is a canonical token from a closed allowlist, never a raw
provider string. Contradictory evidence (a status that disagrees with the code,
a conflicting nested code, an out-of-range status, an unreadable field) yields
no diagnostic at all rather than a guess, and an unsupported code is discarded
while an independently valid status may still classify. `billing_error` maps to
`unknown`, not `quota`; `quota` and `context_limit` are reserved and are not
emitted by the current adapter.

The field never changes the outcome it accompanies: `code`, `message`,
`provenance`, `phase`, `category`, `providerCode`, receipt state, retry and
fallback behaviour and CLI exit codes are identical with or without it. Records
without the field stay valid, and a decoded or persisted diagnostic that fails
revalidation is stripped rather than invalidating the record. A late
`agent_failed` may fill a diagnostic that a settled failure is missing; it never
replaces an existing one and never rewrites the settled terminal.

`turn.prompt` returns `{ accepted: true, commandId, turnId, clientRef? }` only after
its asynchronous preflight accepts the prompt. That receipt is a durable,
**non-terminal pending claim**, not a process-durable terminal result. The SDK
later finalizes that claim with exactly one `SdkPromptTerminalOutcome`; cleanup
may follow only after the claim is durable.

The authoritative public reconciliation query is `Q26` / `turn.result`, scoped
to the same live session runtime. Callers supply `kind: "prompt"`; its `outcome`
field is exposed only after finalization. A pending claim is never represented
or exposed as a terminal outcome. `turn.prompt_status` remains a legacy
prompt-only alias that injects the same `kind`.

Every prompt and skill status response includes `receiptState`: active records are `absent`; terminal records are `present`, `missing`, or `unknown`; unknown lookup is `unknown`. Ordinary success requires `status: "terminal_ok"`, `receiptState: "present"`, and readable non-empty text or an artifact path. A failed execution may retain a partial `present` receipt. Legacy version-1 reconciliation records without this additive field remain readable and project `unknown` rather than optimistic success.

Callers that must recover from a lost acknowledgement should assign one fresh
`clientRef` (a trimmed, non-empty string of at most 128 characters) to each
logical prompt, then reconcile through the broker-bound CLI:

```sh
gjc sdk session raw query <sessionId> --query turn.result \
  --json-input '{"kind":"prompt","clientRef":"request-018f"}'
```

The alternate selector uses the same `kind` with
`{"kind":"prompt","commandId":"command-id","turnId":"turn-id"}` as its JSON input.

The result status is `admitted`, `accepted`, `in_flight`, `terminal_ok`, `failed`,
or `unknown`. `admitted` means the host generated the submission's `commandId`
and `turnId` but still runs its preflight (for example a pre-prompt compaction)
and has not acknowledged it yet; a submission whose preflight is rejected or
cancelled (including by the requester connection closing) then reports `failed`
with `receiptState: "missing"`, meaning it never ran and was not recorded. Known records include `acceptedAt`; in-flight and terminal records add
`startedAt` and/or `terminalAt`; finalized records include `outcome`; failed records
also include a bounded sanitized `error.code` and `error.message`. Cursors, partial
generated-ID pairs, mixed selectors, and extra selector fields are rejected.

Correlated `agent_failed` is a sanitized, nonterminal diagnostic. It may arrive
while the prompt is still `accepted` or `in_flight` and does not itself carry a
finalized `outcome` or prove that the exact run and its tools have settled. The
correlated `agent_end` carries the terminal `outcome`; a finalized Q26 record
remains the authoritative result. Clients correlate these frames and Q26 by the
prompt identifiers, not infer terminality from a failure diagnostic, stream
activity, or an earlier pending claim.

Reconciliation state survives client disconnect/reconnect. With the session-private durable store (`.sdk-reconciliation/`), accepted and terminal prompt records also survive **GJC session-process restart** for the same session identity within capacity, subject to crash-consistent fsync. An ordinary non-terminal prompt record at restart finalizes its pending outcome and receipt state. A prompt with the explicit `deadlineRecoveryPending` marker is the exception: it remains `accepted` or `in_flight`, and its staged pending outcome is not exposed by Q26 while the SDK retains a durable recovery owner. A process restart does not recreate a missing exact-run/tool observation, so the pending outcome stays private until a real terminal event or new settlement evidence arrives. If ownership or settlement remains uncertain, the record stays nonterminal and recoverable instead of being converted into a synthetic deadline failure. A stopped prompt without receipt evidence becomes `terminal_ok + missing`; failed prompt or skill settlement without body evidence becomes `unknown`. Eviction or absence still returns honest `unknown`; that means the prior outcome is unknowable, not that execution did not occur. Active records are capped at 128 per kind and are never aged into terminal. Terminal records are capped at 256 per kind and evicted oldest-terminal first, with no age-based eviction. Reconciliation stores no prompt, transcript, credential, or provider-response body.

### Request-owned queue cancellation and execution deadlines

SDK-only ordinary abort cancels a snapshot of its authenticated requester's
already-admitted preflights, including a prompt accepted durably but not yet
started. It cancels those per-request controllers without borrowing another
run's abort authority; foreign admissions and later pipelined requests are not
part of the snapshot. A local `aborted: true` acknowledges cancellation, not a
new durable execution terminal. For already-accepted work, recover its original
`clientRef` through `turn.result`; unconfirmed terminal persistence remains
uncertain and never permits mutation replay.

Before consumption, a prompt diverted into steering retains its own queue-removal
capability; cancelling it must not abort unrelated active work. After consumption,
its durable completion belongs to the exact consuming run and cancellation domain.
A trusted natural terminal settles each joined accepted prompt with its own
correlation. Confirmed queue removal settles only that submission, without waiting
for an unrelated run. A deterministic cancellation receipt waits for that
submission's durable terminal; held or failed persistence remains uncertain,
including same-key replay. Retired queue authority cannot be reused to abort the
root run.

Confirmed queue residence suspends the terminal lease. Actual consumption or
own-run promotion starts a fresh bounded lease, renewed only by attributable
progress in the same consuming run and cancellation domain. Session teardown
retires joined attribution; late predecessor progress or terminal events cannot
adopt or settle a successor. Transport or delivery failure alone does not prove
execution settled and does not retire a live unsettled execution owner.

`turn.prompt` remains ordered and non-idempotent. Its envelope `idempotencyKey`
does not replay a response or produce `idempotency_conflict`. A retained duplicate
`clientRef` fails before execution with `client_ref_conflict`, but callers must not
reuse a `clientRef` as a retry mechanism: after eviction the same value can identify
a new prompt while the old outcome remains unknown.

### GJC-private SDK image staging

Authenticated machine attachments can stage image bytes without enlarging the
private SDK's **256 KiB frame limit**. These are internal GJC SDK controls, not
standard ACP methods, MCP tools, or a new public image capability. Attach through
the Router as usual; do not discover endpoints or credentials yourself.

When installed, `runtime.capabilities` lists `turn.image.begin`, `turn.image.append`,
`turn.image.finish`, and `turn.image.discard`. A custom host transport must provide
authoritative live-connection membership and the host's internal read-only definitive
exact-run settlement observer; otherwise the controls are not installed. This observer
waits for ledger settlement events independently of socket or host lifetime, not a
bounded snapshot or polling loop.
The notifications host also requires its internal run-domain and terminal-owner
observers and active-handle accessor before advertising staging.
Model-facing and chat adapters cannot invoke these machine-only controls.

1. `turn.image.begin` takes `{ mimeType, byteLength, sha256, batchId? }` and returns
   `{ id, nextSequence: 0 }`. Supported formats are static PNG, JPEG, WebP, and GIF;
   animated PNG, WebP, and GIF images are rejected. The digest is lowercase SHA-256
   of the original bytes. Each image is at most 20 MiB.
2. `turn.image.append` takes `{ id, sequence, data }`, with canonical base64 encoding
   of at most 96 KiB decoded bytes, and acknowledges `nextSequence` and
   `receivedBytes`. Sequence numbers must be contiguous.
3. `turn.image.finish` takes `{ id }` and validates size, digest, MIME, dimensions,
   static-image policy, and decoding without transcoding. `turn.image.discard` takes
   `{ id }` to abandon an unredeemed upload.
4. `turn.prompt` can take `stagedImages: [{ id }]` instead of `images`. Redemption is
   atomic, ordered, one-shot, and scoped to the same authenticated connection and
   session. Image-only prompts may use `text: ""`; direct and staged images cannot
   be mixed. Provider input retains the original bytes and MIME without transcoding or
   byte loss.

There are at most 16 outstanding uploads and 16 images per prompt. Each session has
separate 64 MiB upload-source and accepted-source admission limits; accepted base64
storage is charged in addition to source bytes against the shared 256 MiB process
budget, along with transient decode memory. Each session permits one in-flight
`finish`; another session can decode concurrently when process capacity permits. Uploads
expire after 120 seconds without valid progress; optional same-owner `batchId`
progress renews only live peers. Stock hosts remove unredeemed leases on
disconnect. Custom transports should forward close notifications for immediate
reclamation; every access, including async decode completion, also rechecks
liveness, and missed close notifications cannot extend the expiry deadline. Accepted
image capacity belongs to the consuming execution, not the socket: disconnect,
queue residence, an unrelated terminal, or uncertainty alone cannot release it.
Failed admission or confirmed queue removal releases never-executed capacity.
Acceptance or cancellation does not prove an unadopted producer has stopped retaining
images: its capacity remains charged until that submission actually settles.
Once execution starts, an exact resource-settlement proof is required: even an
attributed cancelled `agent_end` or transport teardown may leave tools running.
Each retiring reservation has one event-driven settlement continuation, with no
polling or observation cutoff. A late exact settlement releases its capacity even
after transport or host teardown; shutdown does not wait for a still-live producer.
Unknown runs, quarantine, and observer failures retain capacity and produce a
process-level diagnostic rather than claiming settlement. Internal budget snapshots
expose retained process source/accepted and transient charges. The existing ledger makes quarantine
irreversible, so quarantined executions remain charged for this process's lifetime
rather than claiming their tombstones prove settlement. An adopted execution
without an exact resource handle or owning domain also stays charged.

Promotion into an own-run is not itself proof that execution started. If the
execution producer positively refuses that exact queued invocation before it can
start, its image reservation retires only after the enqueue producer returns.
This is a failed prompt, not queue cancellation; normal durable-publication
rules still apply. Missing lifecycle events, a generic error, or teardown do not
provide this no-start authority. Started or ambiguous executions still require
their exact settlement proof.

An ambiguous prompt response must not be replayed: recover the original `clientRef`
through the correlated `turn.result` contract. Reusing a retained
`clientRef` returns `client_ref_conflict` before staged-image redemption, not a second
acknowledgement or execution. Missing or consumed staged IDs return
`image_upload_unavailable`; a closed session or connection still returns `resource_gone`.

ACP's public contract remains `session/prompt` with `ContentBlock.image`
(`type: "image"`, base64 `data`, and `mimeType`), negotiated through
`agentCapabilities.promptCapabilities.image`. See the pinned
`@agentclientprotocol/sdk` schema and the upstream [content specification](https://agentclientprotocol.com/protocol/content).
That capability does not advertise `turn.image.*` or `stagedImages`, and the generic
`_gjc/sdk/control` passthrough keeps refusing them. When a prompt's inline images would
push the `turn.prompt` frame past 256 KiB, the ACP agent itself stages each image through
`turn.image.*` (96 KiB chunks, `batchId` = the prompt's `clientRef`) during prompt
preflight and sends `stagedImages` instead. Images that fit stay inline. Only the
text-only frame is still bound by the cap: oversized prompt text is rejected before
dispatch. A cancel, watchdog expiry or staging failure before dispatch discards every
staged ID, and a definitive `turn.prompt` rejection discards the IDs it was handed.

A turn an ACP client submits through the generic `_gjc/sdk/control` passthrough
(`turn.prompt`, `turn.follow_up`, `turn.abort_and_prompt`, `skill.invoke`) is owned by
that client's SDK connection, so the bus sends the turn's frames to it correlated to the
control response's `commandId`/`turnId`. No `session/prompt` owns that turn, so the ACP
agent publishes its output as `session/update` notifications until the turn's terminal.
The agent holds correlated frames that arrive while the control response is in flight
and publishes them in order once the response names the turn. A replacement that was
queued as a steer starts no turn of its own. Correlated output of turns the client did
not submit, and of prompts it cancelled, stays unpublished.

### Cancellation outcomes and inactivity limits

`turn.abort` returns a typed disposition. A caller that does not own the target
receives `resource_gone`; it must not treat that result as cancellation of another
prompt.

`turn.abort_and_prompt` carries the same authority. When the requester does not own
the active run (another connection's prompt, or a turn the host started itself, such
as an interactive terminal turn), nothing is aborted: the replacement text is queued
as a steer bound to that exact running turn. Successful queue admission returns
`{ accepted: true, commandId, turnId, aborted: false, queuedAs: "steer" }`. When the
request carries an `idempotencyKey`, that steer is recorded durably under the key: a
retry with the same key returns the recorded steer, with the same `commandId` and
`turnId`, without queueing the text again or starting a replacement run, even after
the targeted run has ended. The replacement also leaves other connections' pending
prompt preflights in place. An owner's replacement result is unchanged.

The fallback cannot target a successor run: if the captured run ends before queue
admission, the request is rejected without delivery; an unconsumed fallback is
removed when its target run ends rather than promoted to a follow-up. A keyed
rejection is durable, so retrying the same key cannot send it to a later run.
An acceptance acknowledges queue admission, not that the running model consumed
the text. If queueing succeeded but recording acceptance failed, the result has
`accepted: false` and `status: "uncertain"`; reconcile using the **same**
`idempotencyKey`, never a new key that could duplicate the delivery. Reusing a key
with different text returns `client_ref_conflict`. The `abort-and-prompt:` prefix
is reserved for internally derived steer references; explicit `turn.steer`
requests cannot use it as their `clientRef`.

A same-key replay is fenced to no run. If retention evicted the recorded steer
between the replay lookup and its durable reservation, the fresh reservation is
rejected at queue admission instead of reaching whichever run is current.

Coordinator force-send and force-delegate record a steer disposition, remove the
synthetic replacement turn, and retire the prompt reservation in one transaction.
No crash can leave a recorded steer next to a phantom active turn; an exact-key
replay re-runs the same idempotent transition and never dispatches again.

`sdk.promptDeadlineMs` defaults to `3_600_000`. It accepts only safe integers in
`[60_000, 86_400_000]`; there is no disable value. The SDK snapshots the setting
when the prompt is durably accepted as the initial inactivity lease. Fresh
**attributable** progress for the exact accepted `commandId`/`turnId` — `tool_execution_start` /
`tool_execution_update` / `tool_execution_end` observed at the prompt/agent runtime boundary — renews the deadline to
`lastProgressAt + sdk.promptDeadlineMs`, bounded by the hard maximum `sdk.promptMaxRuntimeMs`
(default `21_600_000`, same `60_000–86_400_000` range). Only tool-execution events for the
accepted turn count — including a running tool's partial-result `tool_execution_update`, so a
long-running tool that streams output (e.g. a multi-minute compile) keeps renewing the lease mid-run;
heartbeats, streaming text/thinking deltas, retries, other turns/sessions, and
unrelated session noise do not renew the lease, and out-of-order delivery never shortens it. The
hard maximum is never unbounded: every renewal is capped at `acceptedAt + sdk.promptMaxRuntimeMs` so a
wedged or continuously noisy prompt still reaches a deterministic terminal outcome. Terminalization then has a fixed `10_000` ms
grace period, which is not configurable. A controlled terminal failure reaches ACP
as JSON-RPC `-32603` with `data.code` of `prompt_failed` or
`prompt_deadline_exceeded`.

`sdk.flushWorktreeOnDeadline` (default `true`) autosaves uncommitted changes in the session's linked worktree as a WIP commit when a prompt deadline retires a prompt. For a primary checkout it requires an explicit `true` opt-in written in the user/global config or a runtime override, because the checkout is a directory the session does not own. A project `.gjc/settings.json` or `.gjc/config.yml` does not count. Without that user opt-in, the flush is skipped and the prompt still terminalizes.

At expiry, the SDK fences the exact accepted prompt's run and waits for its
dispatched tools to settle before publishing `prompt_deadline_exceeded`. A
cancellation produced by that deadline fence does not replace the timeout
failure with a successful `cancelled` result. If exact run or tool settlement
cannot be proven, Q26 remains `accepted` or `in_flight`, the pending outcome
stays private, and no terminal frame is published until recovery proves
settlement.

## Read-only broker observation

`observeExistingBroker({ agentDir, expectedGeneration?, timeoutMs? })` reports what an
already running broker publishes about itself and does nothing else. It owns discovery
and authentication internally, so callers never receive credentials, socket coordinates
or private discovery objects, and it is the only broker entry point that cannot start,
ensure, retire, restart or recover a broker, spawn a host, replay a lifecycle operation
or write error evidence. It never enters `SessionRouter`, `SessionLifecycleService`,
`ensureBroker`, `Broker.start`, retirement, recovery, lifecycle lookup, model resolution
or session enumeration.

The returned value is a detached frozen snapshot, not the broker's mutable discovery
object: `schema: "gjc.broker-observation"`, `version: 1`, `ok`, `observedAt`, and either
a `broker` record (`generation`, `build.packageVersion`, `build.buildId | null`,
`diagnosticProtocol: 1`) or an `unavailable` record whose `message` is a fixed literal
keyed by `reason`. `generation` is the broker's publication-incarnation id fixed at its
startup — not `endpointGeneration`, not the package version — and the initial
publication, the authenticated response and the final publication must all agree on it
and on the internal owner/process/root identity. An `expectedGeneration` mismatch, or a
replacement publication observed during the request, fails closed without reconnecting
or ensuring.

`timeoutMs` (1..10000, default 2000) is a single absolute budget for the whole
observation; expiry outranks a later refusal. A broker that publishes no generation or
diagnostic protocol is `unsupported` rather than a synthesized compatibility success.
The CLI projection of this facade is `gjc sdk diagnostics broker` — see
[SDK session CLI](sdk-session-cli.md). Observation qualifies on darwin arm64 with Bun
1.4.0 on a local ownership-enforcing APFS volume and activates only the fixed package or
cached native artifact; a missing or mismatched artifact is `unsupported`, never
extracted or repaired. This is observation, not signed supply-chain attestation.

## Skill invoke reconciliation

`skill.invoke` accepts optional `clientRef` and returns an early accepted receipt
`{ accepted: true, commandId, turnId, clientRef?, name, path, lineCount?, args? }` after
durable/preflight accept (SDK control path), not after skill completion. Query prior
status with `Q26` / `turn.result` and `kind: "skill"`. `skill.invoke_status`
remains a legacy skill-only alias that injects the same `kind`. Kind-scoped indexes
mean prompt and skill `clientRef` values never collide. Skill records use the same
capacity/retention limits, but an active skill record at restart settles with
`error.code = process_restart`.

## Correlated steer acknowledgement (Q30)

`turn.steer` accepts an optional `clientRef` (trimmed, non-empty, at most 128 characters). When present, GJC hashes the exact validated steer text with SHA-256 and durably reserves `dispatching` before queueing. The result contains `sessionId`, `clientRef`, `status: accepted | rejected | uncertain`, known `acceptedAt` or `terminalAt`, and bounded error metadata; it never echoes text.

Replay the same `clientRef` with the same text to recover the retained result without dispatching again. Reuse with different text returns `client_ref_conflict`. A live `dispatching` record and a restart during dispatch both project `uncertain`; GJC never automatically redispatches an ordered control whose first effect is unknowable. Query the same session with:

```json
{ "type": "query_request", "query": "turn.steer_status", "input": { "clientRef": "steer-018f" } }
```

Q31 returns `accepted`, `rejected`, `uncertain`, or `unknown` and never dispatches work. Settled steer records share the 256-record oldest-terminal-first capacity bound with no age-based eviction; live dispatching records are not terminal-evicted. Existing uncorrelated `turn.steer` calls retain their legacy non-idempotent behavior. Version-1 reconciliation remains additive, and only digest plus bounded metadata is stored—never steer text.

## Model profile discovery and validation (Q27)

`Q27` / `models.profiles.list` pages the effective model-profile catalog owned by
the attached session. Rows are sorted by exact ID and contain only:

```json
{ "id": "codex-medium", "displayName": "codex-medium", "source": "builtin" }
```

`source` is `builtin` or `configured`. The attached host also adds a boolean `available`:
`false` means activation preflight already knows it would refuse the profile, for any
reason: missing credentials, an unknown model, or an invalid proxy setting (a non-default
role only has to exist in the catalog; bare role selectors need credentials). The field
carries no reason, so `false` is not necessarily an authentication problem. `true`
means it would be accepted. When the host could not read a
credential state, `available` is omitted: absence is unknown and must not be treated
as missing credentials. Profiles from `<agentDir>/models.yml`
override built-ins with the same exact ID, including their display label. Profile
IDs are not trimmed, case-folded, sanitized, or restricted to safe-token names;
discover the exact ID and send it unchanged. The retired `codex-standard` alias is
fallback-only and never shadows a configured profile with that exact ID.

Q27 uses retained-revision, connection-bound pagination. Continue an issued cursor
to finish its stable snapshot; a fresh cursorless query observes the current
registry. The query accepts no root, path, or selector input. An invalid or
unreadable `models.yml` fails closed with `model_profile_registry_error` rather
than returning a plausible built-ins-only catalog.

Broker `session.create`, `session.fork`, and `session.resume` validate `modelPreset`
before spawning against the same `<broker.settings.agentDir>/models.yml` authority
that the child receives through `GJC_AGENT_DIR` / `GJC_CODING_AGENT_DIR`. Unknown
IDs return `unknown_model_profile`. Both typed errors include bounded `details`
with `requestedProfile` where applicable, whole exact `availableProfiles` entries
that fit the detail budget, and `discoveryQuery: "models.profiles.list"`. The
discovery pointer is authoritative when the bounded error cannot include every ID.

The same lifecycle operations accept an optional `modelId`: an explicit
`provider/model` pin with `gjc --model` grammar (#4707). Coordinators resolve it
against the full model registry (the CLI `--model` surface, not the
authenticated-only subset) before sending the create request, so unknown ids are
rejected before any session exists. The broker guards only its shape; the child
applies it exactly like a CLI `--model` selection, which also means an explicit
`modelId` wins over `modelPreset` when both are supplied — the same precedence as
`gjc --mpreset <profile> --model <model>`. The full effective order is:

```
modelId pin  >  modelPreset  >  configured modelProfile.default  >  role/resume/default
```

The pin is a guarantee, not a preference. The coordinator validates against its
own registry and the child owns the registry that actually serves requests, so
the two can drift (a model removed, a provider disabled, an extension that
failed to register). On drift the child fails session construction before
readiness and before any profile application, disposes the partial session, and
reports an error naming the pinned selector — it never publishes success on a
substituted model. Coordinator validation refreshes the registry per request
(offline, from the on-disk discovery cache) so ids added or removed after an
earlier pin are judged against current contents.

### Active provider query (Q29)

`Q29` / `providers.list/active` pages the providers currently eligible for model
selection through the same authenticated, retained-snapshot envelope as Q10. Each
row is the non-secret DTO `{ provider, connectionKind }`, where `connectionKind`
is `credential` or `credentialless`.

Provider IDs are returned exactly as they appear in Q10 `model.provider`: existing
mixed-case, spaced, punctuated, and long custom IDs are preserved without aliases
or normalization. Rows are deduplicated and ordered by UTF-8 provider bytes.
Join Q29 to Q10 by exact provider ID; Q10 remains the full configured catalog.

A credentialed discovery-only provider appears only after fresh discovery proves
the exact model is usable. Static configured models can appear without a network
probe. The query never invokes a model, refreshes credentials, probes a remote
account, or exposes credentials, account metadata, paths, or provider responses.

Resolver failures are atomic and return
`{ "code": "internal", "message": "Unable to resolve active providers." }`.
They omit a page and restart metadata. An expired continuation follows the shared
cursor contract and returns `error.code: "cursor_expired"` with
`error.restartQuery: true`. Malformed cursor strings return `invalid_cursor`;
cross-query or selector mismatches return `invalid_input`.

## Ordinary interactive asks (Q34 / C06)

`ask.requests.list` (`Q34`, new after 0.19.3) lists pending ordinary **attended
TUI** asks. `ask.answer` (`C06`) answers exactly one listed interaction. Use the
Router-issued attachment's existing query/control methods; no terminal parsing,
PTY input, private-registry access, or workflow-gate synthesis is needed.
`workflow.gates.list` and headless workflow-gate routing are unchanged. An empty
ask page does not imply that no workflow gate is pending.

Session query request (inside the existing attachment envelope):

```json
{ "type": "query_request", "id": "q1", "query": "ask.requests.list", "input": {} }
```

The response uses the normal bounded, revisioned query page and continuation
cursor contract. Input fields are not accepted. Each item includes `id` (opaque,
single-use interaction identity), required `questionId` (opaque logical question
identity), `sessionId`, `question`, `options` (exact answer values),
`interaction` (`selector`, `custom_editor`, or `clarification_editor`),
`controls`, and `answerSchema` (JSON Schema for the **answer**, not the envelope).
Optional state includes `multi`, `selectedOptions`, `recommendedIndex`,
`timeoutMs`, `transitionCount` (trailing synthetic Other/clarification options),
and `editor: { title, prefill }`. `prefill` is initial editor content, not a live
stream of unsubmitted terminal keystrokes. Example response:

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

Answer with an exact listed option, editor text, or enabled typed control:

```json
{ "type": "control_request", "id": "a1", "operation": "ask.answer",
  "input": { "id": "opaque-request-id", "answer": { "kind": "value", "value": "Blue" } } }
```

The only other answer shape is
`{ "kind": "control", "controlId": "navigation_forward" }`, and only when that
control is listed and enabled. Multi-select values **toggle one option**; query
again after each toggle, then use the enabled Next/Done control. Select Other
or clarification by its exact published value, re-query for the new editor ID,
then submit non-whitespace text. Entering or leaving the terminal's inline
editor also rotates the public ID. Never reuse an ID across transitions.
`questionId` stays stable across toggles, selector/editor/back transitions, and
revisiting a question within the same invocation. It is minted once per logical
question per tool execution, so different questions or later tool calls have
different identities even when their text and author-supplied question IDs match.
Use `(sessionId, questionId)` to identify a desktop question card and `id` to bind
an answer to its current interaction. Do not derive either ID from question text.

`ask.answer` waits for the existing AskTool receipt settlement, not just queue
acceptance. Its response is:

```json
{ "id": "a1", "ok": true, "result": {
  "id": "opaque-request-id", "sessionId": "session-id", "settlement": { "kind": "commit" }
} }
```

`settlement` can instead be `{ "kind": "resolve_without_commit", "reason": ... }`
(for example `toggle`, `other_transition`, `clarification_transition`,
`clarification_submitted`, `empty_navigation`, `aborted`, or `shutdown`) or
`{ "kind": "invalid", "reason": ... }` when AskTool rejects the submitted
response under its existing semantic limits. Only `commit` means an answer was
committed. An SDK receipt does not fabricate a notification-delivery acknowledgement.

Malformed envelopes, unsupported values/controls, extra answer keys, and blank
editor text return `error.code: "invalid_input"` without consuming the request.
Unknown, wrong-session, already claimed, completed, or transitioned IDs return
`"stale_request"`. The control's session comes from its attachment, not a
caller-supplied session ID. The first valid remote submission claims the ID
atomically, but a local answer already winning the race can still cause its
settlement to be `resolve_without_commit/aborted`. Re-query after stale replies
or uncertain transport outcomes rather than replaying a consumed ID.
Local renderer rejection also settles a losing submitted SDK receipt without
commit, including rejection and SDK submission in the same synchronous tick.
Cancellation and shutdown actively end the wait even when a renderer does not
reject its promise on abort; shutdown fences already submitted remote replies.

Query pages are snapshots, not leases: continued pages may contain IDs that
have since become stale. Poll with a fresh query for live state. Local answers,
notification answers, SDK answers, cancellation, timeout, and session teardown
remove pending rows; local/remote races use the same AskTool receipt lifecycle
and cannot both commit. Observation and attachment do not replace terminal or
notification answer sources, and disconnecting an observing app does not
cancel the terminal's question. This source change is not an installed-CLI fix
until a containing release is installed; 0.19.3 does not expose Q34.

## Project progress snapshot (Q32)

`Q32` / `session.progress` returns one read-only snapshot of the session's
project progress for orchestrators that supervise GJC as a subordinate agent.
It is the same projection the human `/progress` command renders — one
computation over durable session state (goal mode, todos, the session ultragoal
plan `goals.json`, active workflow state and HUD chips, subagent lifecycle
records, recorded quality-gate receipts and review verdicts) — so the two views
cannot disagree. The query accepts no input fields, writes nothing, and never
invokes a model.

ACP clients call it through `_gjc/sdk/query`:

```json
{ "method": "_gjc/sdk/query", "params": { "sessionId": "…", "query": "session.progress" } }
```

ACP clients also get the human view as the builtin `/progress` command: it is
advertised in `available_commands_update`, and a prompt consisting of exactly
`/progress` is answered by rendering this query's snapshot as plain text
(`end_turn`, no model turn). Like any prompt it holds the session's prompt
slot until the report is published, so a concurrent prompt gets `conflict`;
`session/cancel` ends it with `cancelled` without aborting a host turn.
`/progress` with arguments is an ordinary prompt, as in the TUI.

MCP (`gjc_session_query`) and `gjc sdk session raw query` use the same query
name. The response is a single-item page whose item has
`schema: "gjc.project_progress.v1"`:

| Field | Meaning |
| --- | --- |
| `state` | Completion state: `complete`, `awaiting-completion`, `blocked`, `in-progress`, `not-started`, `paused`, `dropped`, or `no-tracked-work`. |
| `completion` | `basis` (`ultragoal-stories`, `todos`, `goal-status`, or `none`), `done`/`total` counted units, `percent` (`null` when `basis` is `none`), `allUnitsDone`, `complete`, and a plain-language `explanation`. |
| `execution` | `goal`, `ultragoal` (story counts plus bounded per-story status and receipt flag), and `todos` (counts plus bounded items); each is `null` when not recorded. |
| `activeWork` | `story`: the active story, else the next pending one, in Ultragoal scheduler order — blocked, review-blocked, and failed stories are never reported as next (failed stories are only retried on an explicit `--retry-failed`), so it is `null` when nothing is schedulable. `todo`: the in-progress (or next pending) todo. `workflows`: active workflows with their phase and HUD chips, bounded, with `omittedWorkflows` counting the rest. `agents`: subagent counts, where `waiting` is queued or paused subagents. |
| `verification` | `storyReceipts` (complete stories with and without a quality-gate receipt; `null` until a story is complete) and published `reviewVerdicts`. |
| `attention` | Blockers, pending items, and notes, each with `kind`, `source` (`ultragoal`, `workflow`, `subagents`, `todos`, `goal`, `state`), a stable `ref` (story id, workflow skill, or source key) when one exists, and text. |
| `sources` | `sessionStateRead`; `unreadable` durable sources (`workflow-state`, `ultragoal-plan`), which are excluded from every count; `recovered` sources whose snapshot record was unreadable but whose contents were rebuilt from authoritative per-entry records (per-workflow `active/<skill>.json` entries); `discarded` sources whose readable derived snapshot still listed workflows without an active per-entry record (for example, a deactivation whose snapshot rebuild never ran), which are dropped as stale and never reported as active; and `unresolved` sources listing workflows without an active per-entry record in a snapshot that cannot be identified as legacy state or a derived snapshot, which are neither reported as active nor confirmed absent. An unreadable workflow snapshot with nothing to recover from is `unreadable`, never reported as "no active workflows". Workflows are always projected from the per-entry records; only a legacy root-only snapshot without `active_skills` keeps its own workflow. A per-entry record that exists but cannot be read or holds no usable workflow entry (for example `{}`) makes `workflow-state` `unreadable`; it is never treated as a deleted entry. |

Semantics are deliberately conservative. Units count equally and open units
earn no partial credit; `percent` is never 100 while a unit is open and never 0
once one is done. `complete` requires every counted unit done, the session goal
(if any) complete, and no subagent running, queued, or paused; otherwise a
finished unit set reports `awaiting-completion`. Verification reports only
recorded receipts and verdicts: receipt freshness is not validated and no
confidence score is derived. Subagent counts come from the session's in-memory job records and
reset with the process. Lists are bounded (`omittedStories`, `omittedItems`,
`omittedWorkflows`, `omittedAttention` report the remainder) and durable text is stripped of
control characters and length-bounded. A session without a progress source
returns `unavailable`; input fields return `invalid_request`.

## Answer semantics

A remote reply answers a pending ask in every session state:

- **Interactive / TUI mode:** the ask tool races the local selector against the
  remote reply (first valid answer wins). A client submits generic `reply` using
  the active presentation `id`; a local answer emits `action_resolved`
  (`resolvedBy: "local"`) and that presentation becomes non-repliable.
- **SDK workflow gate:** generic `reply` still uses the active presentation
  `id`, never `workflowGateId`. The resolved gate drives the session the same
  way a local answer would.

A session has at most one active answerable presentation. Interactive asks and durable workflow gates are serialized; further Q12 gates wait in a durable queue. A same-server reconnect replays the active `action_needed` with the same presentation ID. After a process restart, previously pending or accepted-but-unadvanced records are quarantined diagnostics and a reconstructed workflow remints fresh durable gate and presentation IDs. Terminal, stale, and reissued action IDs never regain authority.

Generic and direct controls may race. Once the native generic claim is acquired, it wins; a direct control that atomically retires the exact unclaimed active presentation first wins instead. Losing direct controls fail without advancing the gate, and losing generic replies are stale/non-repliable. Clients must not retry by matching text, durable IDs, or presentation history; they must fail closed rather than guess when session or action identity is unsafe or ambiguous.

### Durable workflow controls and Q12

`workflow.gate_answer` and `workflow.plan_approve` operate on the durable Q12
`gate_id`, not `action_needed.id`. Managed adapters bind `expectedSessionId`
from their current Router-issued attachment. Process-isolated operators use the
raw-control flow documented in the [SDK session CLI guide](./sdk-session-cli.md); they do not construct protocol frames.

`expectedSessionId` omission remains accepted and audited for the entire SDK v3 line so deployed v3 control clients continue to work; new clients must send it now. It cannot become mandatory, or be removed from the controls, before SDK v4 and at least one full published deprecation release/window with deployed-client notice. A supplied session mismatch is rejected before the gate resolver runs. Neither control accepts a presentation ID, remaps an old ID to a reminted gate, or uses heuristic matching.

Q12 (`workflow.gates.list`) exposes durable query records and additive SDK v3 diagnostics. A pending record preserves its workflow fields including `gate_id` and adds `id: "pending:<gate_id>"`, `tag: "pending"`, and `answer_recorded: false`. An accepted-answer diagnostic uses `id: "diagnostic:<gate_id>"`, `tag: "accepted"`, `answer_recorded: true`, and `resolved_at`, plus one `post_accept_disposition` value (`accepted`, `terminalized`, `advanced`, `continuation_lost`, or `unknown`) so an operator can distinguish a gate still waiting for continuation from one whose answer was durably advanced. A restart quarantine diagnostic uses `id: "diagnostic:<gate_id>"`, `tag: "quarantined"`, `answer_recorded`, and optional `lifecycle` containing `state: "quarantined"`, its restart reason, `quarantinedAt`, and an optional `supersededByGateId` after a remint. When available, every record also carries the originating `runtime_turn_id`; raw answers and derived answer values are never exposed. Diagnostics are query-only: they cannot be routed, answered, or promoted. Treat Q12 as the durable status surface, not as generic-reply authority.

### Coordinator MCP question pull loop

The Coordinator MCP bridge is a separate, public-safe pull surface for external coordinators. `gjc_coordinator_list_questions` requires `session_id` and reconciles pending `workflow.gates.list` rows on every call, returning bounded public `questions`, `diagnostics`, and `reconciliation`. It accepts `status: "pending"`; `status: "open"` remains a compatibility alias. Multiple pending rows can be returned. A pending row carries its safe question shape, public option ids, and `answer_binding`, never raw/private gate payloads or values.

`gjc_coordinator_submit_question_answer` requires `session_id`, `turn_id`, `question_id`, `answer_binding`, `answer`, `idempotency_key`, and `allow_mutation: true`. It re-lists/revalidates after restart and resolves through `workflow.gate_answer`, not generic `ask.answer`. An incomplete reconciliation returns `terminal_uncertain`; stale, terminal, missing, or ownership-mismatched rows cannot be answered. Re-list after restart rather than retaining old identifiers. An identical retry with the same idempotency key replays the accepted result; conflicting reuse returns `idempotency_conflict`.

This contract does not change #2549/#2551 or unattended plain-CLI behavior.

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

## Minimal provider adapter example

Provider integrations compose SDK core's `SessionRouter`; they never read endpoint files or retain URL/token credentials:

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

`SessionRouter` performs exact endpoint resolution, credential custody, replay, reconnect, rotation, and dispatch-time stale-lease rejection.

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

For idle-only retirement, pass `target: { ...authority, ifIdle: true }` (or
`ifIdle: true` in the broker `session.close` input). This is independent of the
endpoint identity fence. The runtime synchronously checks its own turn,
prompt-queue, continuation, foreground bash, side-question and owned async-job
state, including side-turn credential preflight and an in-flight session recap
request, then closes prompt admission
through disposal. New prompts, completion/continuation delivery, `/btw`, and
IRC/background side turns are refused.
If work is pending, the host stays running and returns `busy`, with lifecycle
certainty `retryable`; retry the identical request and key once idle. No
broker-side snapshot probes or signal fallback implement the idle check.
Successful idle-fenced close retains the existing identity-checked teardown
path, including spawn authority cleanup after the host exits. Ordinary close
without `ifIdle` remains forced.
Accepted-close teardown does not depend on delivering its response: dropped or
rejected acknowledgements still lead to shutdown, while the caller receives an
honest refused/uncertain result. An already-gone managed spawn substrate settles
only after the exact generation/owner pin matches proven host exit; mismatches
remain refused. Other spawn retirement paths retain their existing requirements.

`busy` is not terminally replayed from the lifecycle ledger. `endpoint_stale`
still is: close can report it on a post-dispatch generation recheck, including
after shutdown escalation, so it is not a no-effect receipt. Re-resolve the
endpoint authority and use a new request key for that refusal. The session CLI
preserves `busy` and an unindexed target's `not_found` as definite public codes
instead of collapsing them into `operation_failed`.
The `not_found` no-effect proof applies only to ordinary close's unindexed-target
check; generic lifecycle `not_found` failures keep unknown effect certainty.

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
  current; reuse, regression, or safe-integer wrap is classified as unknown
  rather than manufacturing a successor relationship.
- `unknown` is fail-closed. Reasons distinguish invalid input, unavailable or
  incomplete index reconciliation, an unobserved session/generation, ambiguous
  authority, and detected generation reuse. Consumers must preserve uncertain
  lifecycle state rather than treating `unknown` as retired. Expired positive
  evidence is reported specifically as `proof_expired`.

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
exactly the generation it serves. Treat a generation as an opaque safe integer,
not a counter that starts at `1`: replay cursors and notification publication
ids recorded against one generation never position or deduplicate another
generation's events.

Proof survives Broker, Router, and consumer process restart because it is read
from the durable session index, not Router attachment memory. Positive terminal
proof has the session-index `maxAgeMs` lifetime (30 days by default), even when a
delete tombstone is retained longer for audit. Row-bound compaction may evict a
whole session sooner. After proof expiry, compaction eviction, or loss of a
complete index, `generationStatus` returns `unknown`, never a synthetic
retirement proof. This bounds the public proof surface independently of durable
Broker audit retention.

## Fallback chains

Model-role selectors may be ordered fallback chains; see [Fallback chains](./models.md#fallback-chains) for configuration and retry-budget details. Resolution-time skips do not consume attempts. When a request-time retry advances to another eligible entry, the selected default fallback remains sticky for later prompts in that session until an explicit model selection or a chain reset changes it.

`model_fallback_switched { eventId, from, to, reason, role, scope, activeIndex, chainLength, attemptsUsed }` is the canonical session lifecycle event for every real fallback-model switch. It replaces the legacy `retry_fallback_applied` / `retry_fallback_succeeded` event names. Embedding clients can subscribe to this in-process session event; managed adapters receive only the status projections their SDK-core integration supports.


## Managed session-directory adapter guidance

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

This is a readonly resolver/listing contract. Do not import `@gajae-code/coding-agent/session/internal/*`, derive `v2-…` names, write bindings, or implement migration/cleanup in an adapter; private internal subpaths are intentionally unavailable from the packaged module. Treat `network_unsupported`, binding/security errors, incomplete listings, invalid candidates, and foreign candidates as non-authoritative results rather than retrying with a guessed path.

The resolver uses canonical native identity: supported POSIX and Windows local aliases can designate one scope, while UNC/network workspaces are unsupported. Scope digests are collision-resistant identifiers, not injective aliases, credentials, or authentication. The owner-only checks protect managed local storage paths but do not authenticate an adapter or make hostile concurrent filesystem races safe. Adapters that need mutations must use the higher-level lifecycle/session APIs rather than the readonly directory API.
## Managed notification adapters

GJC ships managed SDK adapters for Telegram, Discord, and Slack. `SessionRouter` resolves one session-owned endpoint per attachment and keeps every endpoint credential inside SDK core. Provider daemons receive only opaque attachment capabilities; they neither change the wire protocol nor expose a remote shell.

The recommended interactive path is `/settings` → **Notifications**. It owns
setup, health, test, recovery, reconnect, local enablement, and Telegram
removal without exposing stored credentials.
`gjc notify setup` remains the authoritative CLI fallback for headless and
automated environments.

Notification credentials and `notifications.*` settings are global-only.
Project notification keys are
ignored and runtime notification overrides are rejected. Telegram pairing
revalidates the complete bot-token/chat identity immediately before polling and
again before activation. A foreign or unknown owner is never killed, reloaded, or taken over;
setup fails closed without saving or exposing the raw token.

Configuration completeness, provider-local quarantine, durable desired intent, effective enablement, runtime readiness, and delivery outcomes are separate contracts. The global `notifications.enabled` master never erases provider credentials or desired flags. `/settings` edits secrets through explicit `keep`, `replace`, or `remove` actions, commits only the selected provider in one CAS batch, and reports post-commit observer or activation failures without pretending the durable save rolled back. Malformed provider-local values are quarantined for explicit repair while safe sibling providers remain usable; malformed global notification structure remains fail-closed.

`GJC_NOTIFICATIONS=0` suppresses only automatic generic current-session admission. Explicit `/notify on` can opt the current session back in without mutating durable provider state, and direct provider APIs remain governed by provider effectiveness and their own runtime readiness. Telegram, Discord, and Slack attachments are reconstructed through `SessionRouter`; no provider receives the shared endpoint token.

- [Telegram notification onboarding](./telegram-onboarding.md) documents
  `gjc notify setup` and private-chat pairing.
- [Discord notification onboarding](./discord-onboarding.md) documents
  `gjc notify setup discord`, required configuration, thread lifecycle, and
  least-privilege permissions.
- [Slack notification onboarding](./slack-onboarding.md) documents
  `gjc notify setup slack`, Socket Mode configuration, immediate envelope ack,
  and thread lifecycle.

`gjc notify status` reports provider completeness, repair/quarantine state, desired intent, effective enablement, and masked tokens. Destination identifiers remain visible and may be sensitive. The Discord and Slack setup commands are non-interactive and require their documented identifier and token flags; supply secrets through an approved local mechanism, not examples, committed files, shell history, logs, or chat. `gjc notify health --provider <provider> --probe` performs a provider-owned REST diagnostic even when complete credentials are intentionally inactive, while `gjc notify test --provider <provider>` additionally requires effective enablement and runtime readiness.

Session lifecycle and attachment routing are SDK-core services shared by every
chat provider. `SessionLifecycleService` authorizes typed create, fork, resume,
close, delete, and list requests, derives the Broker idempotency identity, and
projects credential-free outcomes. The Broker remains the only lifecycle
executor and durable terminal authority.

`SessionRouter` consumes the Broker `SessionIndex`, resolves exact endpoint
authority, retains endpoint credentials and SDK clients, and owns replay,
reconnect, rotation, and stale-attachment revocation. Telegram, Discord, and
Slack receive only opaque current-generation attachments. Provider daemons own
transport leases, cursors, rate limits, threads/topics/messages, presentation
journals, and delivery receipts; they cannot read endpoint files or tokens,
allocate SessionIds, or perform session process lifecycle effects.


## Managed Telegram daemon (bundled reference client)

The managed Telegram client is a provider supervisor and presentation adapter.
It owns the single `getUpdates` poller and Telegram topic state, while
`SessionRouter` reconstructs SDK attachments from Broker state. A provider
restart never creates, resumes, closes, or mutates a GJC session by itself.

For Telegram forum topics, the daemon deletes the presentation topic through
`deleteForumTopic` (falling back to `closeForumTopic` when deletion is unavailable)
when `SessionRouter` retires the current attachment or when the daemon confirms
that no eligible local session still owns the topic. A resumed session creates or
rebinds a fresh current-generation topic before sending again. Topic cleanup is
best-effort and cannot change the Broker lifecycle result.

### Singleton poller and trust model

Telegram `getUpdates` allows only one active long-poll owner per bot token. The
managed daemon enforces **one bot token = one getUpdates poller** with a local
lock/state file under the agent directory. New sessions attach to the existing
fresh daemon owner instead of starting another poller, preventing Telegram 409
conflicts.

The trust model is intentionally strict:

- setup pairs exactly one private Telegram chat;
- runtime accepts updates only from that paired chat id;
- groups, supergroups, channels, and unpaired users never receive session names,
  action ids, pending status, or configuration hints;
- daemon state stores a token fingerprint, not the raw bot token.

### Routing in private-chat topics

The paired private chat prefers Telegram topics for coordinator/lifecycle sessions
(Threaded Mode). The daemon tags messages by session, stores compact callback
aliases for inline buttons, and routes replies back to the exact session/action.
Ordinary sessions use flat delivery and do not create topics. A forum-enabled
supergroup is no longer required: when the bot owner enables Threaded Mode in
@BotFather, the daemon creates topics only for admitted orchestration sessions.
GJC cannot enable Threaded Mode through the Bot API; setup only verifies the
capability and guides the manual BotFather toggle.

If BotFather's per-bot **Bot Settings** menu does not show **Threads Settings**
or **Threaded Mode**, the supported fallback is the normal private-chat pairing.
Setup can be saved as `threaded=unverified`/`threaded=unknown`, and the daemon
still tries topics when Telegram allows them. When `createForumTopic` is refused,
the daemon does not drop the send: it routes the notification to the normal
(flat) paired private chat and posts a one-time nudge: `Flat Telegram private chat
supports outbound notifications and inline ask buttons only. Enable Threaded Mode
in @BotFather > Bot Settings > Threads Settings for free-text replies and session
commands.` Pairing is private-only, so flat delivery stays within the user's own
private DM.

Supported reply paths:

- tap an inline button on an ask notification;
- reply inside the session's thread/topic (replies are thread-native; the
  topic identifies the session, so no session tag is needed).

In threaded mode the user can also adjust per-session behaviour with in-thread
config commands: `/verbose` (per-tool-turn assistant text), `/lean` (settled
assistant answer at idle plus immediate ask lead-ins; the default),
`/verbosity <lean|verbose>`, and `/redact <on|off>`. The legacy
`/answer <session-tag> <answer>` command is removed — replies are routed by the
topic they arrive in.

Flat fallback keeps outbound notifications and inline-button answers working, but
plain free-text never guesses from the global pending-ask set. Free-text replies
and `/verbose`/`/lean`/`/verbosity`/`/redact` commands are thread-native and
require Threaded Mode/topic routing. Enable Threaded Mode in @BotFather > Bot
Settings > Threads Settings when you need free-text replies or session commands.
Do not pair a group, supergroup, or channel to work around a missing BotFather
menu; the bundled setup flow is
private-chat only, and non-private chat ids remain fail-closed to avoid session
data leaks.
Because the flat private chat has no per-session topic, flat idle markers carry
a short session tag (`🟢 Agent idle · <tag>`, last six characters of the session
id) so concurrent sessions stay distinguishable. The tag never appears on asks
or in threaded/topic delivery, where the topic itself identifies the session.

Unknown, expired, or restart-unvalidated callback aliases fail closed: the daemon
sends guidance and does not guess a target session or action.

### Discord and Slack setup

Discord and Slack use the same internal notification events and reply protocol as
Telegram. Store only runtime credentials in local GJC settings or environment;
never paste bot tokens, webhook URLs, transcripts, prompts, host paths, or raw logs
into docs, tests, issues, or PR comments.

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
### Redaction

`notifications.redact` strips sensitive content before remote delivery, but
**asks are exempt**: an ask is an interactive prompt the human must read and
answer remotely, so its `question` and `options` are always sent unredacted
(otherwise it would be unanswerable). When redaction is enabled, `idle`
summaries are removed and streamed content frames (`turn_stream`,
`context_update`, `image_attachment`) are suppressed at their emit sites. The
content-free `awaiting_input` notice is still delivered. When redaction is
disabled, all content is delivered unchanged.

### Local `/notify`

Inside a GJC session, `/notify` controls the current session only:

- `/notify status` reports enabled/disabled state, daemon observation when known,
  and redaction state without printing secrets;
- `/notify off` disables the current session's notification endpoint and removes
  its discovery record without mutating global Settings;
- `/notify on` re-enables the current session when global setup is complete and
  `GJC_NOTIFICATIONS=0` is not forcing opt-out.

## Session lifecycle and attachment surfaces

SDK core exposes two related provider-neutral capabilities:

1. **`SessionLifecycleService`** accepts an authenticated actor, an explicit
   operation capability, a stable caller request key, and a typed target. It
   derives one Broker idempotency key and invokes the canonical Broker lifecycle
   operation. Results never expose endpoint URLs, tokens, process identities,
   cleanup paths, or raw Broker receipts. Successful create, fork, and resume
   results may include the credential-free `endpointGeneration` plus opaque
   `endpointIncarnation`; pass both back for an exact close authority rather
   than deriving a replacement identity from the numeric generation. A supplied
   saved-session `sessionIdentity` is enforced as the transcript snapshot
   precondition for resume and fork.
   For `session.list` targets that include `cwd` and `resolveSessionId`, the
   Broker attaches `savedSession` only after managed-scope and transcript
   identity validation. It retries one complete scan after a concurrent source
   change; a continued omission includes `savedSessionOmission` with the
   requested session ID and a path-free reason, never transcript contents or
   credentials.
   A validated exact lookup may also include `savedSession.recap`, with
   `schemaVersion: 1`, `source: "model"`, `text`, `sourceEntryId`,
   `requestEntryId`, `model: { provider, id }`, `generatedAt`, and `entryId`.
   The key is omitted when there is no current recap or the file identity
   changes during the read; that alone never omits an otherwise valid
   `savedSession`. The lookup never calls a model and never writes or repairs
   the transcript. Consumers reject a present but malformed recap as
   `malformed_response`. Plain index rows and ACP listings carry no recap, and
   the broker index does not persist one.
2. **`SessionRouter`** owns live attachment discovery and transport. It validates
   the exact indexed endpoint generation, keeps credentials and `SdkClient`
   instances private, replays from the attachment cursor, reconnects after
   rotation, and revokes stale capabilities. Provider-facing attachments expose
   only `sessionId`, `generation`, `isCurrent()`, and `send()`.

### Dispatch-boundary observers (managed router path)

`SessionRouter.request(sessionId, frame, expectedGeneration?, expectedAttachment?, options)`
accepts two optional synchronous observers in `options` — the supported
dispatch-boundary surface for transport-close-aware consumers (#4640):

- **`beforeDispatch(context)`** — fires immediately before the wire write.
  Throwing (or any synchronous failure) aborts the dispatch with nothing on the
  wire, no sent record, and a retryable rejection carrying the caller's own
  error. Returning a thenable (e.g. an `async` function) is a contract
  violation: the dispatch aborts pre-send and the eventual rejection is sunk.
- **`onDispatch(context)`** — fires synchronously immediately after the frame is
  handed to the socket, never before. `context.frame.id` is the exact correlated
  identity a response must carry; from this point a transport close before the
  response settles the request as `uncertain_after_send`. Observer throws and
  returned-thenable rejections are sunk; they can neither displace settlement
  nor reach the process unhandled-rejection channel.

The observer `context.frame` is a **deep-frozen, credential-redacted copy**: the
injected session endpoint `token` (and any other credential field) exists only
on the internal wire frame and is never handed to observer code, and mutation
attempts throw in strict mode. The raw credential-bearing `SdkClient` remains
unexported (`./sdk/client` is blocked in the package export map); the router is
the only supported path to this boundary.

There is no daemon-owned lifecycle control endpoint, provider lifecycle ledger,
notification-root scanner, or provider-created SessionId. Telegram `/session_*`
commands call the SDK lifecycle service directly. A Telegram update or topic
reservation supplies the stable provider request identity; the Broker allocates
the SessionId, and Telegram CAS-binds the returned opaque ID to its presentation
mapping.

### Lifecycle trust and recovery

- paired provider identity and operation capability are checked before the
  Broker call;
- retries reuse the same provider request key; replay and at-most-once lifecycle
  effects apply while the Broker ledger retains that identity. Eligible settled
  identities may be evicted oldest-first under capacity pressure;
- `terminal_uncertain` remains uncertain and is reconciled from Broker ledger,
  effect marker, process incarnation, endpoint/index, readiness, and exact
  cleanup evidence only;
- provider transport restart reloads cursor and presentation state, while the
  Router reconstructs attachments from Broker state;
- stale endpoint generations and attachments fail closed;
- provider topic/thread/message cleanup cannot rewrite a confirmed lifecycle
  outcome.

### Phone test guide (create / close / resume from Telegram)

End-to-end manual check once `gjc notify setup` has paired your private chat:

1. Run `gjc notify setup` and start or reload the Telegram provider supervisor.
   The supervisor owns only the Telegram poller and presentation state.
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

Commands are accepted only from the paired chat. Duplicate Telegram updates and
replayed topic reservations reuse their original request identity; they never
allocate or spawn a second session.

## Master mode surfaces

`gjc --master [--scope repo|pwd|global]` launches an interactive-TUI-only
master session (default scope `repo`). The master receives one bundled
operating-guidance block appended after custom system-prompt transformation and
exactly one scoped, no-probe broker peer snapshot immediately before its first
accepted provider request; idle masters collect nothing.
Snapshot rows mark other master sessions with `role: "master"` and name each
child's spawning master with `spawnedBy: { masterSessionId, self }`, so two
masters in one scope can tell their own children (`self: true`) from each
other's. `self` is an advisory display hint and grants no permission; nothing
checks it before a lifecycle request. A row that does not come from the state
root the spawned child registered in (an ambiguous session id, or the same id
opened or resumed elsewhere) carries no `spawnedBy`. The Broker records that
state root as a canonical (symlink-resolved) path when the child registers, so
retargeting a symlinked state root later does not move the owner to another
directory; a spawn recorded without that canonical root names no row.

Master orchestration is broker-routed and best effort: scoped discovery via
`gjc sdk search` (result-level scope envelopes, exact worktree/cwd identity,
no scope fallback) and task-seeded children via the local-only `gjc sdk spawn`
(see docs/sdk-session-cli.md). The broker is the sole authority for
master-created lifecycle: an opaque idempotency identity serializes each spawn
behind a durable create-or-join claim, seed delivery is Q26-correlated (never
blindly re-sent), close mutates only an exactly re-proven substrate, and
orphaned children converge through ordinary close after
`sdk.masterOrphanGraceMs`. Task text and master capability are transient
dispatch inputs and never persist in any durable store, log, or output.

Supervised managed tmux launches (Broker-spawned sessions and interactive root
`gjc --tmux` launches, on macOS and Linux) publish a private (`0600` file in a
`0700` lifecycle root) child binding before the supervised child starts.
Windows has no owner-only reader for that binding, so a managed launch there is
refused before allocation. Launches that do not
run the supervisor, such as `gjc session create` without a launch
specification, start `gjc` directly and receive neither a binding nor exact CLI
admission. The derived state path of a supervised launch is named through its
canonical trusted anchor (the workspace, or its `.gjc` when present), so a
workspace, an in-repository `.worktrees` bucket or a `.gjc`
reached through a symlink passes the no-follow verification of the private
lifecycle root. The `_session-*` tail below `.gjc` stays lexical, so a link
inside managed storage is still refused (`gjc_tmux_managed_storage_unsafe` or
`managed_owner_storage_unsafe`); an operator-pinned
`GJC_COORDINATOR_SESSION_STATE_FILE` is used as given (after the usual trimming
of the environment value) and never lexically normalized, because a `..` after a
symlink resolves elsewhere than its lexical form. A supervised root launch
refuses a pin whose directory is not absolute, contains `..`, or ends in
whitespace (`gjc_tmux_state_file_pin_unsafe`), because its supervisor would
reject that directory or read it trimmed as another one. The refusal comes
before any tmux lifecycle storage, coordinator bootstrap directory or tmux
session is created. A Broker-redacted
launch, and every macOS launch, publishes an opaque binding that carries
neither the launch command nor a command digest, so prompts and flags such as
`--api-key` never reach disk there; an ordinary Linux launch publishes a
recoverable binding with its exact command and digest, which only Linux
owner-loss recovery uses. The supervisor receives the child argv as its own
arguments (`--internal-managed-owner-supervisor -- <argv...>`), shell quoted
once in the pane command and never re-encoded, and accepts any argv with a
nonempty executable; empty later arguments of a root `gjc --tmux` launch are
passed through (a Broker launch spec still requires nonempty arguments). The CLI validates its
exact session, generation, run, incarnation and child token through
`readOwnerOnlyFile`, a bounded native read (at most 64 KiB) that keeps the
acquired descriptor authority for the whole read, reads the bytes twice, and
fails on any link, ownership, mode, ACL, size, or metadata change. Launcher and
supervisor publish sibling evidence in the same private lifecycle root, so a
read whose metadata changed mid-window (`metadata_changed`) is re-acquired from
scratch a bounded number of times; identity, link-count, ownership and ACL
failures are never retried. There is no pathname fallback.

Because the argv is not re-encoded, an argument that fit tmux's pane command
limit (about 16 KiB, `command too long`) before supervision still fits. JSON
escaping can still expand a Linux recoverable binding (a control character
becomes six bytes), so a Linux launch whose serialized argv exceeds 63 KiB is
refused with `managed_owner_command_too_large` before any tmux session exists,
rather than failing in the supervisor; pass such input through a file.

Opaque bindings never grant crash-recovery authority. Recoverable predecessor
bindings and SIGABRT receipts remain a separate Linux-only capability backed by
recovery-fs; stale binding schemas are rejected rather than migrated. Windows
managed-owner admission is unsupported: managed tmux/psmux launches are rejected
before supervisor or session allocation and lifecycle-state writes, with the
bounded reason `gjc_tmux_managed_launch_platform_unsupported:win32`. This guard
is defense in depth for direct managed launches: Broker `session.spawn` selects
the headless substrate on Windows before any launch, so it never reaches this
guard. A rejected managed launch is never retried as headless. Ordinary
unmanaged Windows launches are unchanged.
Off Linux, a child binding without any receipt is ordinary history once its exact
supervisor and every process admitted through it have positively exited, so
relaunching the same pinned session then starts fresh; any receipt there still
fails closed as unavailable recovery evidence.

Every owner generation publication (a pinned relaunch, `gjc session create`
from a pinned shell, a harness launch, or a raw `publish_generation` request)
checks its predecessor inside the same generation lock that publishes the
replacement; callers cannot publish around the check. A supervised child whose
generation is already published is admitted only while that generation is
still current, read under that lock; a child whose generation a relaunch
replaced first (for example because its supervisor had not yet published the
binding the relaunch would have found) is blocked with
`owner_generation_stale`, and an unreadable current generation blocks it with
`owner_generation_unverifiable`. So a relaunch either sees the live
predecessor's binding and refuses, or the predecessor's child never runs. On
Linux a child whose generation is not yet published is admitted; its launcher's
own publication then fails against any replacement and removes the session. Off
Linux that cleanup is not relied on, because the launcher may have died: the
launcher passes the generation baseline it captured before creating the session
(`GJC_MANAGED_OWNER_LAUNCH_BASELINE`), and a child of a generation not yet
published is admitted only while that baseline is still current, read under the
lock; otherwise it is blocked with `owner_generation_stale`, and without the
baseline with `owner_generation_unverifiable`. Before any publication has created
the session's lock database, only an absent baseline is admitted, without the
lock; a publisher that runs later scans after taking the lock and finds the
child's record.

Admission denial does not depend on being able to save a diagnostic. Unsafe or
unavailable storage never receives a fallback pathname write: the child stays
blocked with exit 75, and when the durable handoff cannot be persisted through
retained private authority (always the case off Linux) it writes the bounded
`managed_owner_admission_blocked: handoff_not_persisted` diagnostic.

Source installations must rebuild the native addon (`bun run build:native`)
when updating this admission boundary; the native loader rejects any candidate
addon, including a retained same-version variant, that lacks `readOwnerOnlyFile`
and moves on to the next compatible one; compiled installations need a matching
CLI/native build. Editing source or replacing files does not update a running
Broker.

Darwin has no identity-bound signal API for an external process, so managed
shutdown there uses the existing generation-fenced owner intent instead of
signaling a reconstructed supervisor PID. `forceCloseGjcTmuxSession` proves the
pinned supervisor, its child binding and the tmux session metadata, then
publishes the intent no-replace while holding the generation lock that the
supervisor also takes. The binding is found through the generation's own
supervisor index (`supervisor-<generation>.json`, published by that supervisor
after its binding), never by scanning the lifecycle root, so history that a
reused pinned session leaves from earlier generations never limits a close. A close that arrives before the supervisor
has published its binding waits inside the same close deadline only while that
exact supervisor stays live; an untrusted, ambiguous, or still-unavailable
binding fails closed. A binding's `created_at` is never compared with the
current wall clock, so a backward clock step does not block a close, and the
close deadline itself runs on monotonic time: the verdict wait accepts a verdict
only if its reads completed inside that deadline, and a forward clock step during
the child's cleanup does not reject a verdict accepted that way.
Before its CLI starts, an admitted Darwin child installs a handler for the
cooperative signal (SIGUSR2) and recorders for SIGTERM, SIGHUP and SIGINT, then
publishes `cooperative-ready-<generation>.json` naming its pid and child token.
Whichever of these signals the child handles first creates
`shutdown-cause-<generation>.json` exclusively: `cooperative` for SIGUSR2, which
then starts the ordinary SIGTERM shutdown, or `signal` for any other. A
cooperative signal that arrives after another cause records nothing and starts
no second shutdown. A child whose shutdown already began before the installer
ran (its postmortem cleanup started) publishes no readiness and is never
relayed to.
The supervisor polls for that intent,
validates it against its own binding, generation and server key, relays only to
a child whose readiness record names that exact child, and relays in
two durable phases under that lock: it publishes a pending record for that
exact intent (`relay-<generation>.pending.json`), samples the relay instant,
rechecks the intent's deadline on that instant, relays SIGUSR2 exactly once
through its original child spawn handle (by signal number: Bun's
`Subprocess.kill` resolves signal names with Linux numbers), and only after the signal was actually
sent publishes the confirmed relay record (`relay-<generation>.json`, stamped
with that instant) and removes the pending record. A declined, expired or
unverifiable attempt renames the pending record to an `.unsent` name instead. A
close succeeds only when the pinned supervisor has exited, the terminal verdict
matching the published intent exists, and the supervisor's reconciliation of
the child's exit (`supervised-exit-<generation>.json`) explains it: the child
recorded the relay as its first cause and ended through its own exit with 0 or
143, or through SIGTERM. Publication alone, a timeout, an exit without a
verdict, a verdict while the supervisor is still alive, or an unexplained child
exit (`owner_term_child_exit_unexplained`; the supervisor publishes the
generation's `unexpected_owner_loss` incident before the exit record) is not success, and guarded session cleanup is
skipped. A verdict the child published before such an exit stays immutable
history but never completes the close. The child's runtime-state marker is its
own signed report at the moment it wrote it, and the supervisor cannot re-sign
it: a child that persisted `completed` and then died keeps that marker, so the
failed close, the incident and the `supervised-exit` record are the reconciled
outcome. A plain OS SIGTERM to the
supervisor still stops its child but never claims an operator verdict: on
Darwin, and on any generation with a supervisor index, a terminal is classified
as an operator shutdown only when the confirmed relay record names the pending
intent, the intent was still valid at the relay instant, the terminal was
observed at or after that instant, and the indexed child recorded the relay as
its first termination cause. An unrelated signal observed before the
relay is therefore recorded as owner loss, whichever observer (supervisor or
child sidecar) publishes first, while a child that handles a timely relay late
still completes. A child observer that finds the generation lock held while a
relay is pending or its confirmed record is being flushed waits up to 3 seconds
for it instead of ending with `owner_verdict_unavailable`. That wait stays inside
the child's postmortem cleanup deadline, and only the child holds the key that
signs its runtime marker, so a relay whose persistence outlasts the wait leaves
the recoverable `owner_verdict_unavailable` marker even if the close later
succeeds. A pinned relaunch is
refused with `managed_owner_predecessor_live` while a supervisor of the session,
or any process admitted through one of its bindings, is still live.
A supervisor killed after admission leaves no SIGABRT receipt and never reconciles
its child, so each admitted process first publishes an owner-only
`admitted-<token>-<pid>-<incarnation digest>.json` record of its exact pid and
start time, before its generation fence. The fence and the relaunch's
predecessor check run under the same generation lock: the relaunch either finds
the record and requires that exact process to be gone (a reused pid is a
different process), or replaces the generation first and the fence refuses the
child with `owner_generation_stale`. A child that cannot publish its record is
refused with `admitted_child_record_unavailable`, an unobservable admitted
process fails the relaunch with `managed_owner_replacement_evidence_unavailable`,
and a record that does not match its name or binding fails it with
`managed_owner_replacement_evidence_untrusted`. The check covers every binding in
the session's lifecycle root except the publishing launch's own, not only the
current generation's: a launch that crashed after creating its session but before
publishing leaves a generation that never became current, and its owner may still
be live. A child of such a generation whose binding appears only after a relaunch
published is refused at its fence, because its launch baseline is no longer
current. The closer holds a per-generation closer lock
(`closer-<generation>.sqlite`) from before its intent is visible until it stops
waiting. The supervisor checks that lock before publishing its pending record
and again immediately before signaling, so no relay is newly authorized after
the closer gave up, exited or crashed, whatever the wall clock says. A relay
that had already passed that final check when the supervisor was suspended can
still complete; its pending record then marks the delivery as uncertain. The
child sidecar captures the intent's dispatch synchronously when its postmortem
begins, and only if a relay record for that intent is already visible, so a
SIGTERM whose postmortem began before the relay is never attributed to it. A
SIGTERM that arrives after the pending record is published but before delivery
wins the exclusive cause record, so it is not attributed either. The
supervisor never relays to a child the OS already reports terminated but not
yet reaped. When the child publishes no verdict of its own, the supervisor's
fallback observation claims the relayed intent only if the child ended through
its own exit or the default SIGTERM action; any other fatal signal, such as
SIGABRT, is published with its actual termination as `unexpected_owner_loss`.
Signals carry no sender identity, so the remaining limit is the order in which
the runtime dispatches two signals that are pending at the same time: the one
handled first is the cause.

A supervisor that is stopped or stalled past the intent's deadline, before or
during publication, refuses the expired intent and never relays it. A close
that times out or sees a mismatched verdict retires its own intent at once,
under the generation lock, when it has neither a pending or confirmed relay
record nor a verdict. Otherwise the next close, under the same generation lock,
retires such an intent once expired (renamed to
`intent-<generation>.<intent_id>.undelivered`) when it is expired and has
neither a pending or confirmed relay record nor a verdict, and then publishes a
fresh intent, so retries are not blocked by `owner_intent_replay`. A delivered
intent stays permanent replay history for its generation. A pending record
left without confirmation (for example a supervisor crash between publication
and signal), a verdict, or unreadable relay evidence is uncertain evidence: it
never classifies a SIGTERM as an operator shutdown, and it keeps the intent in
place, so cooperative closes of that generation keep failing with
`owner_intent_replay` until the owner exits. Linux keeps
its kernel-signaled owner path.

Interactive `gjc --tmux` root launches on Linux and Darwin both exec the
managed owner supervisor as the tmux pane process, so ordinary root sessions
and Broker-spawned sessions share the same close path. Because the pane process
must be that exact supervisor, these launches do not wrap it in the
`tmux-exit.json` exit-marker shell; other platforms keep the marker. On macOS
the pane command unsets `MallocStackLogging` and `MallocStackLoggingNoCompact`,
and a source-mode launch runs Bun with `--no-env-file` (as a compiled binary
already does), so neither the tmux server environment nor a cwd `.env` can make
the CLI malloc guard re-exec the supervisor below the pane PID.

Closing a spawned headless child first sends `session.close` to the exact
registration-pinned host endpoint, authorized by the Broker lifecycle marker the
host was launched with and carries in its own index row, then waits up to the
host cleanup deadline (5 s, on monotonic time) for that exact process to exit.
Only a refused, unreachable or still-running host is closed through the
substrate escalation (SIGTERM, then SIGKILL; `TerminateProcess` on Windows). The
close is proven by the exact process being gone, so a child that already exited
(for example after a lost acknowledgement) closes without any signal, and an
identity that is no longer re-proven is never asked or signaled.

On Windows, Broker `session.spawn` (including custom trusted hosts) selects the
identity-fenced headless substrate before any multiplexer probe, because a
managed tmux/psmux child cannot pass owner admission there: Windows has no
owner-only reader for its private child binding. The headless proof file is
still flushed and exclusively created, but Windows offers no directory-entry
flush, so that step is skipped as lifecycle storage already does. The same
applies to the spawn authority journal, which every fresh spawn appends to
before launch: each row is still flushed, and only the directory flush is
skipped on Windows.

Substrate supervisor identity and registered SDK-host identity are distinct
proofs. Before publishing the lifecycle marker, the Broker resolves the actual
host under the original readiness deadline: the headless process itself, or the
positively verified direct child of the pinned managed supervisor. Registration
must match that host's pid and incarnation and the lifecycle request marker.
The supervisor proof remains separate cleanup authority; an empty process
observation is not proof of absence, and ambiguous or replaced children are not
adopted. A generic registration uncertainty is not permission to retry seed
delivery or discard the Broker claim. The Broker selects a managed multiplexer
only where that host can be resolved (macOS and Linux tmux); Windows uses the
headless substrate described above. An
owner that cannot be resolved fails as `lifecycle_owner_unresolved` once the
substrate release is proven, and stays `terminal_uncertain` while it is not. A
substrate that exits on its own while its exact close runs (a host that gave up
at its readiness cutoff) counts as released once its exact proof reports it
gone; a live or replaced substrate does not. Editing source or replacing files does not
update a running Broker; verify a fresh isolated runtime before a separately
controlled Broker replacement.

## Composer and selected-session observations

`composer.catalog` and `composer.complete` reuse the shared command/autocomplete provider. Completion returns exact replacement text and a UTF-16 cursor; display labels are sanitized separately, never substituted for insertion text. `session.info({})` projects model/profile/thinking selection, context, running/compacting/retrying/settling state, tool counts, branch, token rate and creation/persistence metadata. Recorded, active and live usage remain separate with explicit provenance; provisional live counters are not billed cost. Running non-monitor job counts come only from an exact-owner trusted factory resource; missing or retired resources report unavailable, never process-global counts. Identity changes invalidate the observation service.

`composer.complete` and raw `session.info` are prohibited through Telegram/Discord/Slack/MCP/ACP and machine-only through daemon CLI. Native SDK completion retains exact shared-provider file paths and replacements; captured cwd is not a filesystem sandbox. `composer.catalog` and legacy Q06–Q08 remain generic-safe.

