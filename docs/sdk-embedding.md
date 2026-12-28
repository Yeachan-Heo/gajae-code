# SDK

For managed control and notification attachment policy, see [the Gajae-Code SDK](./sdk.md).

The SDK is the in-process integration surface for `@gajae-code/coding-agent`.
Use it when you want direct access to agent state, event streaming, tool wiring, and session control from your own Bun/Node process.

For process-isolated control, use a managed SDK-core adapter backed by `SessionRouter`; raw endpoint discovery and direct WebSocket clients are not public integration surfaces.

## Local host utilities

Import these helpers from `@gajae-code/coding-agent/sdk`:

- `getEmbeddedAvailableModels(session)` filters the current local catalog by the session's credential pins. It does not refresh providers or change the selection.
- `validateEmbeddedConfigPatch(patch)` returns path-specific validation issues without writing settings. Validation does not authorize a write.
- `operatorErrorMessage(error, fallback)` formats local operator guidance. It is not a credential redactor; mask sensitive values before displaying or logging the result.
- `registerEmbeddedProcessCleanup(name, cleanup)` registers a synchronous or asynchronous callback with the process-wide shutdown handler. Ordinary process exit does not wait for returned promises. Use a unique name and call the returned function to unregister. This is not a replacement for session disposal.

## Installation

```bash
bun add @gajae-code/coding-agent
```


## Entry points

`@gajae-code/coding-agent/sdk` is the canonical entry point for embedders. The package root exports the same SDK APIs for convenience.

Core exports for embedders:

- `createAgentSession` for a minimally configured session
- `createEmbeddedAgentSession` for SDK-owned local storage, configuration and extension initialization
- `listEmbeddedProjectSessions`, `forkEmbeddedSession`, `deleteEmbeddedSession` for local embedding storage
- `captureSessionView`, `restoreSessionView`, `SdkSessionView` for exact local conversation presentation
- `Settings` and `getSettingsCatalog` for configuration observations
- `createSdkPreferenceControls`, `createSdkComposerObservation`, `createActivityControls`, `createSdkOperatorControls`, `SideConversationControls`, `AuthorizationControls`, `createSdkDiffObservation` for session-owned controls
- Discovery helpers for retained context/prompt surfaces (`discoverContextFiles`, `discoverPromptTemplates`)
- Tool factory surface (`createTools`, `BUILTIN_TOOLS`, tool classes)

## Quick start (auto-discovery defaults)

```ts
import { createAgentSession } from "@gajae-code/coding-agent/sdk";

const { session, modelFallbackMessage } = await createAgentSession();

if (modelFallbackMessage) {
  process.stderr.write(`${modelFallbackMessage}\n`);
}

const unsubscribe = session.subscribe((event) => {
  if (
    event.type === "message_update" &&
    event.assistantMessageEvent.type === "text_delta"
  ) {
    process.stdout.write(event.assistantMessageEvent.delta);
  }
});

await session.prompt("Summarize this repository in 3 bullets.");
unsubscribe();
await session.dispose();
```

## What `createAgentSession()` discovers by default

`createAgentSession()` follows “provide to override, omit to discover”.

If omitted, it resolves:

- `cwd`: `getProjectDir()`
- `agentDir`: `~/.gjc/agent` (via `getAgentDir()`)
- `authStorage`: `discoverAuthStorage(agentDir)`
- `modelRegistry`: `new ModelRegistry(authStorage)` + background `refreshInBackground()` when the registry is not provided
- `settings`: `await Settings.init({ cwd, agentDir })`
- `sessionManager`: `SessionManager.create(cwd)` (file-backed)
- context files and prompt templates
- built-in tools via `createTools(...)`
- LSP integration (enabled by default)
- `eventBus`: new `EventBus()` unless supplied

### Settings catalog and layer provenance

`getSettingsCatalog(settings)` returns a detached, read-only schema snapshot, not
mutation authority or a managed operation. It includes schema paths, choices,
scalar display values and `settings.getResolutionSnapshot()` provenance.
Scalar origins follow `global < project < runtime`; `default` means the merged
leaf is absent, including when a higher layer replaces its ancestor. `layers`
lists permitted layers declaring the path, even when a higher ancestor replacement
erases it. Object origin `layered` describes construction, not per-leaf provenance.
`resolution.allowedLayers` describes merge policy, not filesystem write permission.

All free-form strings and compound values are withheld, including endpoints,
headers and command snippets. Secret-shaped paths are withheld using the shared
SDK classifier. Only typed booleans, finite numbers and declared enums are displayed;
withheld does not mean unset. UI metadata is not a promise that a terminal row is
visible. Runtime choices report `host-required` and unaudited application timing
reports `unclassified`. This catalog does not install a writer or replace the
notification-atomic editor's ownership. Full settings UI parity remains incomplete.

```ts
import { getSettingsCatalog } from "@gajae-code/coding-agent/sdk";
const catalog = getSettingsCatalog(session.settings);
// durableStorage is storage capability, not an individual save receipt.
```

### Atomic settings batches

`settings.commitAtomicBatch(patches)` writes one file under a single-file CAS: the patch
set is applied to `config.yml` through a staged temp file with fsync, an identity-checked
publish. Cross-file atomicity is **not** provided. A caller that needs to undo a committed
change after activation fails must explicitly call `receipt.restore()`; restoration uses
path-level CAS and refuses to overwrite a newer writer.

```ts
const receipt = await settings.commitAtomicBatch([
	{ path: "temperature", op: "set", value: 0.4 },
]);
// receipt.revisions: path-level before/after hashes and opaque revisions
//   (populated for in-memory Settings.isolated() batches too).
const restored = await receipt.restore();
// status is "restored", "conflict", "discarded", or "not-restorable".
// "restored" includes an independently owned inverse receipt.
// A conflict means a newer writer owns one of the paths; nothing is overwritten.
```

`settings.flush()` and `settings.flushOrThrow()` reserve the pending debounced save so it
cannot be overtaken. A caller that holds an active YAML lease cannot flush that file and
gets `Cannot flush Settings for busy atomic YAML file`; `flush()` resolves after a failed
background save while `flushOrThrow()` rejects.

### Project-isolated settings scope

`skipProjectSettings: true` is a `SettingsOptions` flag.
`Settings.loadForScope({ cwd, agentDir, skipProjectSettings: true })` loads the
global profile (`config.yml`, agent DB initialization and agent-directory legacy
migrations) but skips project-scope discovery and both the config-root and
project workflow migrations. `settings.skipsProjectSettings` reports the scope,
and `snapshot()`, `snapshotForCwd(cwd)` and `cloneForCwd(cwd)` preserve it.

```ts
const settings = await Settings.loadForScope({
  cwd,
  agentDir,
  skipProjectSettings: true,
});
await settings.close();
```

- Project settings discovery and project workflow migrations are skipped.
  The selected agent profile is still read and its legacy settings may be migrated.
- Config-root workflow migration is skipped because its collision check inspects
  `<cwd>/.gjc/settings.json`; a config-root source that collides with the
  workspace is left untouched.
- `skipProjectSettings: true` rejects before opening the agent database or
  reading either profile when `agentDir` resolves to `<cwd>/.gjc`, the project
  settings directory. `snapshotForCwd(cwd)` and `cloneForCwd(cwd)` enforce the
  same boundary for their target `cwd`. The check compares resolved paths
  without filesystem access. Callers must supply a distinct agent profile:
  symlinks and case aliases can still point to the same physical files.
- Omitting `skipProjectSettings` keeps normal project discovery and migration,
  including when `agentDir` resolves to the project settings directory.

### Required vs optional inputs

Typically you must provide only what you want to control:

- **Must provide**: nothing for a minimal session
- **Usually provide explicitly** in embedders:
  - `sessionManager` (if you need in-memory or custom location)
  - `authStorage` + `modelRegistry` (if you own credential/model lifecycle)
  - `model` or `modelPattern` (if deterministic model selection matters)
  - `settings` (if you need isolated/test config)

### Local notification setup

`createNotificationsEditorOperations({ settings, session, sessionManager })` is
the same trusted service used by the TUI. Mutations and external runtime actions
require writable durable settings; memory-only settings cannot configure or start
a notification daemon. Inactive saves reconcile the current session and report
reconciliation failure separately from successful persistence.

Keep prepared Telegram/provider configurations inside the trusted host. They are
frozen, instance-bound, one-shot authority, not renderer JSON. Forward display data
only, bind renderer actions to retained objects, discard on cancellation, and prepare
a fresh draft after a consumed commit attempt. Forged/copied/foreign/replayed
provider drafts return `invalid_draft` without saving bindings. Secret inputs use
`NotificationSetupSecretValue`; never serialize them into renderer state or queries.

Foreign or unknown Telegram daemon identity prevents activation, but permits an
inactive save or discard. Active commit rechecks identity before writing without
locking out external daemon changes. Single-file CAS restoration preserves newer
writers; it does not make configuration and runtime activation cross-file atomic.
Health diagnostics and free-form daemon metadata redact configured provider tokens
and their fingerprints. Recovery endpoint identities and filesystem/path metadata
can still contain sensitive values: keep raw recovery reports inside the trusted
host and sanitize display data before forwarding it. Unknown foreign secrets
cannot be recognized reliably.

Treat runtime-fence and restore-marker failures as degraded: a blocked reconnect
can fail to establish a durable inactive marker. A restore-time marker conflict
may not protect the restored identity or notify observers of retained markers, and
a blocked reconnect after both receipts restore does not establish a marker for
the restored identity. Successful persistence is not proof of successful activation.

### Smart-routing intents and live sampling

`createRoutingSettingsService({ settings, getCatalog, getProviderOrder, isScoped,
activate })` exposes the same preview/apply/refresh/clear/enable intents used by the
TUI. Keep previews inside the trusted host: their display fields are detached from
instance-bound authority, and copied/forged/foreign/discarded previews cannot authorize
writes. Hand-edit confirmation is bound to the exact guarded state and refresh proof;
catalog drift or intervening edits require fresh review instead of silent replacement.
The host must serialize scope changes through each operation's completion.

Refresh regenerates global configuration from the current provider order. Effective
project/runtime overlays remain distinct from persisted global state. Outcomes report
`durability` and `activation` separately; activation-notification failure attempts
single-file CAS restore, preserving newer writers. Restore conflict/failure invalidates
shared authority on that Settings instance; opening another service over stale Settings
does not regain write authority. Reload durable Settings before fresh review. Failed
post-commit view refresh is not evidence that persistence failed.

Sampling changes to `temperature`, `topP`, `topK`, `minP`, `presencePenalty` and
`repetitionPenalty` now reach sessions through Settings' synchronous `apply` phase,
before schema hooks or ordinary observers can start a run. In-flight model runs retain
their captured sampling; later runs use the newly effective values. These six catalog
entries therefore report `next-run`; other unaudited application timing stays
`unclassified`. Session disposal unregisters the listener. Settings UI reads and writes
the active session's Settings rather than a process-global singleton.

### Builtin slash commands over a host transport

Import `ACP_BUILTIN_SLASH_COMMANDS` and `executeAcpBuiltinSlashCommand` from
`@gajae-code/coding-agent/sdk`. The catalog advertises only text-mode handlers
allowed over ACP; it is not the full TUI command list or an authorization grant.
A host must still enforce its own session-rotation and installed-capability policy.

Call `executeAcpBuiltinSlashCommand(text, runtime)` and dispatch its result:

- `false`: not handled; forward the original text through the host's normal prompt path.
- `{ consumed: true }`: handled (including refusal diagnostics); do not start a model turn.
- `{ prompt: string }`: handled with a residual prompt; forward that prompt rather than the original text.

Handlers returning `undefined` are normalized to `{ consumed: true }`. Recognized
commands disallowed over ACP emit an unavailable diagnostic and are consumed.
Other diagnostic-only results can also be consumed; do not infer a model prompt
from absence in the advertised catalog.

`runtime` supplies the matching `session`, `sessionManager`, `settings`, `cwd`,
and three required callbacks: `output(text)` emits operator-visible command text,
`refreshCommands()` re-advertises commands (a non-ACP host may use a no-op), and
`reloadPlugins()` reloads caches and registries and re-advertises them. Optional
`notifyTitleChanged()` and `notifyConfigChanged()` notify host views after changes.
The SDK does not supply a host's plugin-reload or view-notification implementation.

With `{ disabledOnly: true }`, transport-disallowed commands are still refused
and consumed, but enabled commands return `false` without executing. This mode
supports an ACP refusal-policy prepass, not execution of the advertised commands.

### Portable extension interactions and owned jobs

`ExtensionInteractionService` and `JobObservation` are trusted host compositions,
not new managed operations or proof of TUI parity. They are public SDK/root exports.

Construct an interaction service for one session ID, admit a renderer with
`connect()`, and keep its connection ID private to that renderer. Install
`service.ui` through `result.setToolUIContext(service.ui, true)`. Separately call
`initializeExtensions(session, { uiContext: service.ui, reportSendError,
reportRuntimeError, onShutdown })` to initialize extension/function-hook context
and emit `session_start`; it is not a repeatable UI setter.

Pass `drainStartupOnDispose: true` to `initializeExtensions` to keep extension
modules and the model registry alive until startup handlers settle, even when
an event times out. This does not extend the public disposal deadline. Browser
tabs and leases may be reclaimed at that deadline. If `session.dispose()` raises
`SessionDisposalIncompleteError`, wait for `session.awaitDisposeCompletion()`
before releasing resources the session borrowed from the host.
The drain itself has no time limit: later cleanup does not start until every
startup handler settles, so handlers must not wait forever.

`subscribe()` and `snapshot()` expose bounded detached pending requests. Replies
require matching session, connection and request IDs. Reconnect rotates responder
authority while retaining pending requests. Unsupported terminal/dialog callbacks
fail explicitly. A reply, including workflow approval, grants no execution permission.

The host must call `service.dispose()` **before** awaiting `session.dispose()`
and before replacing session identity. Disposal settles pending requests and
refuses later requests, including those from awaited shutdown handlers. Also
register `session.registerToolSessionCleanup(() => service.dispose())` as an
idempotent safety net: cleanup runs after shutdown handlers, so it cannot unblock
a handler waiting for an already-disconnected renderer.

`result.jobObservation` lazily returns a view captured from the factory's actual
background manager and agent owner, not the transcript session ID or the
process-global manager. Repeated settled reads return the same view. While MCP
control admission is held (`session.isMcpControlActive`; for example an MCP
suspend, resume or reconnect through `withMcpControlAdmission`), reads keep
returning the same readable view, and its mutations (monitor and task cancel,
pause, resume, cron deletion, failure acknowledgement) refuse with
`session_transitioning` until admission ends; monitor cancel, cron deletion and
failure acknowledgement still report their usual target errors first. An internal
MCP control that commits a new generation (a conventional `/mcp` connect,
disconnect or reconnect, or an exact-config suspend, resume or reconnect) runs no
transition cleanup: the view is retired at the first getter read after that
commit, which returns a fresh view, and a handle kept from before the commit is
not disposed until then. A read during any other temporary maintenance, such as
compaction, retires the cached view without permanently revoking the unchanged
owner; read the getter again after maintenance to obtain a fresh view only after
the captured generation, session manager, session ID and control scope are
revalidated. An ownership mismatch observed during maintenance remains
invalid even if the old values are later restored; only a committed generation
advance can authorize a new binding. Retired handles remain disposed and must not
be reused. It is
unavailable without a manager, or when first read after disposal. Snapshots filter
jobs, task identities and cron schedules by owner.
Monitor actions require observed generations; cron deletion requires observed
`createdAt`. Folded work is read-only and terminal cancellation refuses with
`already_terminal`. Session cleanup disposes an existing view; stale handles refuse
work, and a manually disposed view is never silently recreated for that committed binding.

### Operator shell cancellation

`session.abortBash()` also covers a pending asynchronous `user_bash` hook.
Cancellation or retired session ownership prevents fallback shell execution and
publication of a later successful hook replacement. `isBashRunning` stays true
until the actual hook/execution promise settles. Hooks are not forcibly stopped,
their side effects are not undone, and hook errors still propagate after an abort;
a cancellation request is not proof that extension work was cleaned up.

## Project inventory and transcript forks

`listEmbeddedProjectSessions({ cwd, agentDir, directory })` returns two independent read-only inventories. It rejects an empty `agentDir` or `directory` before listing either inventory; `agentDir` is never treated as an implicit default-profile alias. `managed` uses the project's resume picker policy, including project sessions. `local` lists the explicitly supplied session directory; callers must scope this directory themselves. Listing does not claim a writer or recover a session. Results can contain raw transcript text (including `firstMessage` and `allMessagesText`); redact it before display or logging.

`forkEmbeddedSession({ file, cwd, directory })` copies the complete captured transcript, including inactive branches, to a new session. Use `{ file, cwd, managed: true, agentDir }` for a managed destination. The source is read without claiming it. The destination uses the caller's `owner.surface` or the current process surface. The caller must close the returned `SessionManager` or transfer it to a session that owns its lifetime. A failed capture rejects before destination setup. Destination setup, malformed schema, oversized input, and source identity revalidation failures before publication leave no destination transcript and are reported as ordinary retryable errors rather than `EmbeddedForkOutcomeUnknownError`. Even invalid entries can trigger managed scope setup or permission repair. In the same managed scope, a repair that changes the captured source identity invalidates the capture. `EmbeddedForkOutcomeUnknownError` means publication started and cannot be ruled out (including when a source identity check fails during or after publication): reconcile the destination files before retrying. `forkEmbeddedSession` uses `forkFromCaptured`'s default `shadow` session-memory mode, which skips the bounded fork path; transcripts above the 128 MiB eager hydration limit are rejected as `oversized` even though capture accepts larger transcripts. An empty inventory alone is not proof of absence, because reads can fail. The SDK does not roll back published evidence or automatically retry. A successful fork follows the session manager's normal terminal behavior, including a best-effort update of the `--continue` breadcrumb when a terminal ID exists.

For a successful captured fork, `manager.getForkPublication()` returns the staged writer's original `ForkPublication` (final file, session ID, managed flag and file identity), or `undefined` without file-backed writer evidence. The result is a copy, not a fresh stat. Appends and replacements do not update it. Switching to another session discards it; reopening a transcript does not recreate it. It is not authorization to delete a transcript or its artifacts.

For a private fork, capture `manager.getForkPublication()` before releasing its writer. Keep each receipt separately when branching changes the identity. After release and durable catalog rollback, `deleteEmbeddedFork(receipt, owner)` refuses a different file even if its session ID and bytes match. Never substitute a pathname when no receipt exists. An unattempted first-turn reservation can release its empty local tree with `manager.discardReservedForkArtifacts()`; this does not remove a transcript.

Pass `branchPending: true` to `createEmbeddedAgentSession` for a private copy. Call `applyPublishedForkProfile?.()` on the result only after both catalog and live publication commit. It returns a warning if the default profile cannot be applied. Cancellation and rollback must not apply it.

## Session manager behavior (persistent vs in-memory)

`AgentSession` always uses a `SessionManager`; behavior depends on which factory you use.

### File-backed (default)

```ts
import { createEmbeddedAgentSession } from "@gajae-code/coding-agent/sdk";

const embedded = await createEmbeddedAgentSession({
  cwd: projectDirectory, agentDir: configurationDirectory, storage: { managed: true },
});

console.log(embedded.session.sessionFile); // absolute .jsonl path
await embedded.session.dispose();
await embedded.releaseResources();
```

- Persists conversation/messages/state deltas to session files.
- Supports resume/open/list/fork workflows.
- `session.sessionFile` is defined.

For a read-only preview, `readEmbeddedTranscriptHistory(file, { entryId, whenTail })` returns the messages, displayed leaf, transcript ID and newest entry without opening a writer or updating the file. Save `whenTail` alongside the selection: if another surface appends, the preview follows the new tail. An unknown selection also falls back to the tail. Without `whenTail`, a strict ancestor of the tail follows newer entries; `isEmbeddedAncestor` exposes this check.

To include fresh-audit restart requests, pass a `RestartSeedProjectionPolicy` as the third argument: `readEmbeddedTranscriptHistory(file, undefined, { agentDir, mask })` previews the newest entry. Use the trusted profile's absolute `agentDir` and its current `SecretObfuscator` (explicitly `mask: undefined` when disabled). An existing SDK session exposes these as `session.getSessionAgentDir()` and `session.secretObfuscator`. Never derive them from the transcript or its location. Without a policy, reserved restart seeds are omitted. With one, the preview includes only seeds verified against the profile's receipts and accepted by its masking policy; seeds requiring external image bytes remain omitted. The check uses an isolated copy of the current mask, including previously learned matches. New matches do not affect the active session. This check does not redact other messages.

Check `history.restartSeedOmitted` before displaying a preview as complete. It is `true` when a reserved restart seed was filtered from the selected conversation, including when no policy was supplied. Other messages remain available. The flag does not attest that the omitted seed was genuine. It is absent when nothing was filtered, including when a seed occurs only on another branch.

Both previews require stable entry IDs: legacy version 1 and unversioned transcripts return `undefined`. Invalid JSON on a non-empty line, malformed patches, and patches appearing before their header or target message also yield `undefined` rather than a partial or stale conversation. Both previews accept at most 65,536 empty lines and 262,144 JSONL records per transcript, counting the header and patch records before applying patches. Before parsing each record, both previews also limit nesting to 128 levels and count each opening object or array and each comma outside strings. The limit is 65,536 per record and 4,194,304 per transcript. Exceeding any limit returns `undefined`. Stored image references are not expanded into image bytes. Both read one nonblocking descriptor, reject non-regular or oversized files before reading, and enforce the eager-read size cap on the bytes read.

`readEmbeddedTranscriptHistory` returns `undefined` rather than a partial conversation if the displayed branch encounters a missing parent or a cycle before reaching a `null` parent. It also returns `undefined` when a stored patch record is malformed, or when a built-in message role lacks its required fields or has malformed content blocks. User, developer and custom message content (including `custom_message` entries) must be a string or an array of text/image blocks; assistant content is text, thinking, redacted-thinking or tool-call blocks; tool results also require `toolCallId`, `toolName` and boolean `isError`. Apps can extend `AgentMessage` roles through declaration merging; the preview passes those extension roles through after only checking that the message is an object with a string `role` and numeric `timestamp`, without interpreting its fields.

`readEmbeddedTranscriptTail(session)` checks the committed tail without moving the open session's cursor. It reads one nonblocking descriptor under the eager-read size cap and returns `undefined` for an oversized, changing, or non-regular transcript, or when its persisted entry IDs are unavailable. This is a display hint, not authorization to write: a filesystem that cannot distinguish same-size rewrites by its timestamps can serve a stale result. An unavailable transcript or mismatched session identity yields `undefined`, not an empty conversation.

`isEmbeddedAppendRefused(session)` reports a write refused because another writer changed the transcript before publication. `isEmbeddedWriteUncertain(session)` reports a write that may already have taken effect, including a latched write failure, a successful replacement followed by a conflicting read-back, or a disk-full append handed to storage. Disk-full uncertainty does not latch an error, so a later write can still retry, and it clears after a successful full rewrite repairs the transcript. Both predicates can be false even when further writes are blocked: relocation checks or serialization can fail before any transcript mutation. Do not automatically replay a write. Reopen and reconcile the transcript first. Neither predicate grants permission to write.

Both readers reject unknown entry kinds by default. For a read-only display of a transcript from a newer writer, pass `{ unknownEntries: "topology" }` as the second argument to `readEmbeddedTranscriptTail` or the fourth to `readEmbeddedTranscriptHistory`. Unknown nodes retain their IDs and parent links but do not contribute messages. `unknownEntries: true` in the result signals an incomplete projection, even when the held and committed IDs match. This does not enable resume or writes. Malformed known entries remain subject to the same checks.

### In-memory

```ts
import { createEmbeddedAgentSession } from "@gajae-code/coding-agent/sdk";

const embedded = await createEmbeddedAgentSession({
  cwd: projectDirectory, agentDir: configurationDirectory, storage: { persist: false },
});

console.log(embedded.session.sessionFile); // undefined
await embedded.session.dispose();
await embedded.releaseResources();
```

- No filesystem persistence.
- Useful for tests, ephemeral workers, request-scoped agents.
- Session methods still work, but persistence-specific behaviors (file resume/fork paths) are naturally limited.

### Resume/open/list helpers

```ts
import { createEmbeddedAgentSession, listEmbeddedProjectSessions } from "@gajae-code/coding-agent/sdk";

const inventory = await listEmbeddedProjectSessions({
  cwd: projectDirectory, agentDir: configurationDirectory, directory: transcriptDirectory,
});
const candidate = inventory.managed[0];
if (candidate) {
  const opened = await createEmbeddedAgentSession({
    cwd: projectDirectory, agentDir: configurationDirectory,
    storage: { managed: true, file: candidate.path },
  });
  await opened.session.dispose();
  await opened.releaseResources();
}
```

### Sessions open in another process

A process that opens a session for writing claims it (see [Session ownership](session-ownership.md)). Under the operator's `session.ownership.mode: enforce`, the factories (`SessionManager.open`, `openExistingStrict`, `continueRecent`) and `createAgentSession` refuse a session another live process holds by throwing `SessionHeldError`, before writing anything. Catch it and fork instead, or ask the user; never retry it in a loop.

```ts
import { createAgentSession, probeSessionOwners, SessionHeldError, SessionManager } from "@gajae-code/coding-agent";

const probe = (await probeSessionOwners([sessionId])).get(sessionId); // { state: "free" | "held" | "unknown", ... }
try {
	const sessionManager = await SessionManager.open(sessionPath, undefined, undefined, undefined, undefined, { surface: "app" });
	await createAgentSession({ sessionManager, owner: { surface: "app" } });
} catch (error) {
	if (!(error instanceof SessionHeldError)) throw error;
	console.error(error.operatorMessage); // names error.holder: its surface and pid
}
```

- `owner: { surface }` names this process to others while it holds the session `createAgentSession` creates (default `sdk`). For a supplied manager, pass the same `{ surface }` as the factory's last argument; `{ surface }` is the only supported form of that argument.
- `probeSessionOwners` never takes a claim and never creates files. A held session it reports as `self: true` is one this process holds; opening it again shares that claim.
- `sessionOwnerHolderPhrase(error.holder)` names the holder for display, for example `the Gajae Code app (pid 4242)`; a malformed or unknown holder reads as `another gjc process`.
- **Continue here** takes a session from a broker-launched host between turns. `resolveSessionOwnership({ surface })` names the caller's surface (or `"exempt"` for a manager that never claims). `checkSessionHandover(error, agentDir, options?)` returns `{ error, target }`: `error` is `undefined` when a wait or recheck finds the session free or held by this process, and `target` is present when the holder is a live broker-launched host the caller can close. `handOverSession(error, agentDir, ownership)` closes a discovered host between turns and then attempts to claim the session for the caller, returning `{ kind: "closed", claim }` or `{ kind: "refused", message }`; a host running a turn refuses with `SESSION_HANDOVER_BUSY_MESSAGE`. `closed` does not prove a host exited: the session may already have been free. `claim` can be absent on fail-open, under `"exempt"` or `off`, or when `observe` or a relaxed live mode permits proceeding despite a conflict or failed check. These modes do not prevent closing a discovered host. If present, the caller keeps `claim` until an open or switch under the same ownership takes its own claim, and releases it with `claim?.release()` in a `finally` on success, failure or cancellation.
- Under `enforce`, a claim that cannot lock (Windows, a filesystem without locks, a stalled lock) fails open and raises one notice per process (once per install on an unsupported platform such as Windows). Without a registered sink it goes to stderr, so an embedding whose stderr nobody reads registers `setSessionOwnershipNoticeSink(message => …)` before its first session opens and shows the message itself; `observe` and `off` stay quiet. The sink is best-effort and non-blocking: the notice is delivered once without waiting for the sink, and a synchronous exception or a returned promise rejection is neither propagated nor logged, so existing `void` callbacks (including `async` functions) remain compatible. A session's own notices (a turn that runs without a claim, an automatic compaction that did not run) arrive as `notice` events on `subscribe`.
- Remote control does not open a second writer: ACP `session/load` and `gjc sdk session send` attach to the holder's endpoint.

For a failed transcript write, `isTranscriptBusy(error)` identifies contention before the write, and `findSessionOwnershipError(error)` returns the `SessionOwnershipError` when the owners directory failed a check. Show the ownership error's `operatorMessage` and let the user retry after resolving the cause. These helpers follow wrappers that only re-raise a refusal. Do not treat a failed rollback, an aggregate of failures, or an uncertain write as permission to repeat the write.

**A process that serves several sessions** (an application with one endpoint per session) must not be closed for one of them:
- Initialize the session's extensions with an `onSessionClose` handler (`InitializeExtensionsOptions`) to answer a broker `session.close` of the session in place. Throw an error with `code: "busy"` to refuse an `ifIdle` close; otherwise resolve, and dispose the session once the SDK calls `onShutdown`. Only that session's endpoint registration carries the broker-private close marker, and it carries no process identity, so no broker, of any version, can verify the process to signal it. The broker closes such a session only through its endpoint, never signals the process, and answers `close_refused` when the owner cannot take the close.
- The budgets nest: answer the close at once and aim to let go of the session (unregister) within 5 seconds; the broker waits 7 seconds for that, inside the client's default 10-second request timeout. An owner that lets go later still lets go, but the broker has then answered `close_refused`.
- A broker that predates this refuses every close of such a session. Publish endpoints only while `brokerSupportsOwnerSessionClose(agentDir)` is true (it starts the broker on demand, which can take seconds, so bound the wait and reuse the answer), so a remote close is answered by the owner; leave `sdkHostModeSupported` off otherwise.
- `sdkEndpointAttachedClients(sessionId)` counts the clients attached to the session's endpoint, leaving out observer-only sockets (an idle chat daemon). Use it to keep a session open while a remote client is attached. `session.isSdkRunActive` tells whether the run in progress carries a remote client's message received through the endpoint, rather than only the process's own prompts, its queued messages or an extension's turns. It is true from `agent_start` for a run a remote prompt started, and from the moment a remote steer or follow-up is consumed into a running run; read it at `agent_start` and at `turn_start` to see both.
- A process that sanitizes its own `process.env` can save a startup snapshot and pass it to `setBrokerLaunchEnvironment(env)` before changing directories. The SDK filters project `.env` values from the snapshot using the same rules as a terminal launch. The broker can outlive the process and launch hosts for sessions in other projects.

## Embedded session factory

`createEmbeddedAgentSession(options)` owns a session's creation, initialization and scoped resource cleanup for applications embedding the SDK. It extends `createAgentSession()` options with required `cwd` and `agentDir`, plus `storage`:

- `{ directory, file? }` opens or creates a transcript in that directory;
- `{ managed: true, file? }` resolves the canonical managed destination inside the SDK;
- `{ persist: false }` creates an in-memory session;
- `{ manager }` adopts an already open/claimed `SessionManager` without opening or re-claiming it. The manager keeps its existing path, destination and claim surface (`owner` is not applied to it), and the SDK closes it on failure and through the returned session's disposal.

Every storage variant refuses a transcript whose recorded directory does not match `cwd` (`Session project does not match catalog`) and runs the applicable managed `local://` migration barrier before constructing the session. Only managers the factory builds are opened or claimed under `owner` (default `sdk`); a supplied `file` is opened under that surface. `createSession` can be injected to replace the SDK constructor in integration tests.

Embedded roots have separate IRC registries by default. To let trusted roots communicate, pass the same `agentRegistry` and a distinct `agentId` for each root. Use `AgentRegistry.global()` to join the process-wide SDK registry. The ID defaults to `parentTaskPrefix` when supplied, otherwise `0-Main`. An explicitly shared registry requires distinct IDs across `createAgentSession()` and `createEmbeddedAgentSession()`. Either factory rejects a collision with the other during startup or while registered, including when an ordinary session uses the implicit global registry (`Agent ID "<id>" is already in use in this registry`). A failed factory releases its reservation. Teardown removes only the session's own registration, never a replacement. After removal the ID is reusable; the host retains the registry.

Task IDs are local to a root session. If two roots start a child with the same task ID, the second child gets a distinct live IRC address (for example `0-Review-2`). Use the registry roster for messaging and the original task ID for task control and artifacts.

With a supplied `authStorage`, discovery runs after credential replay. The initial offline lookup is scoped to the target provider or pinned default when known. Without a target, it reads the catalog without renewing OAuth credentials. A missing OAuth `modelPattern` is discovered through its selected account, not through the workspace default. Other configured providers can supply role and fallback models using existing credentials. If renewal is needed for a missing model, role cycling and managed fallback retry discovery in the session's credential scope when they reach that provider. This includes a missing role on the pinned provider even when its startup model was already available offline.

`primaryControlSurface: "cli"` keeps the embedding's own UI as the session's primary control surface. Remote clients such as ACP then attach beside it without installing their own permission provider, and their close only detaches. The default stays `"sdk"`.

Use `controlOnly: true` with `storage: { persist: false }` for a settings and model-catalog owner. It skips project settings, command and extension discovery, MCP autoload, and default profile activation. `refreshModels(strategy)` refreshes the global catalog rather than a conversation's credential scope. Command refresh, branch and revision are unavailable. This is not a sandbox for untrusted callers.

For a conversation, `revise(input, options)` binds the request to the factory's session. Do not supply a `sessionId`. `branch(entryId)` returns the selected text and whether branching was cancelled. Only a successful branch through this handle renews its authority for the successor. Replacing the session out of band requires a new handle.

When branching a private copy, pass `branchPending: true` to defer applying the default profile. After publishing the fork durably and making it live, call `await embedded.applyPublishedForkProfile?.()` once and surface any returned warning. A full copy can be published without calling `branch`. Once branching starts, cancellation or failure discards the pending profile. The host is responsible for confirming publication and must not apply a profile on rollback.

`initializeUI(options)` binds the host UI through SDK-owned extension initialization; it runs once per extension runner and later calls only rebind the UI context. It may await an interactive `session_start`. A scheduled attempt that never starts because the session changed is not cached, so a later call after the transition settles can initialize. `refreshCommands()` and `refreshModels(strategy)` refresh discovery through the same factory owner and reject a retired session identity. `releaseResources()` joins actual session disposal and any model refresh already in progress before closing the embedding's scoped registry and settings; it is idempotent and retries after a failed close. If session teardown finishes in a way that does not permit dependency release, it rejects without closing the scoped registry/settings; a cancellation acknowledgement alone is not resource-settlement proof. Dispose the session first.

Initialization failures clean up before rejecting: the factory observes both the disposal request and completion results, closes the session manager, disposes a constructed session, and releases scoped dependencies independently, preserving the original failure and aggregating cleanup failures (deduplicating the same failure). When cleanup is incomplete, including deferred dependency release or a failed scoped close, the thrown `EmbeddedSessionInitializationError` exposes `releaseResources()` to retry joining teardown and releasing scoped dependencies. A successful `releaseResources()` does not certify transcript durability; observe session disposal separately.

## Model and auth wiring

`createAgentSession()` uses `ModelRegistry` + `AuthStorage` for model selection and API key resolution.

### Default model and profile selections

Trusted in-process hosts select a profile with
`session.setDefaultModelProfileForControl(name, { persistDefault: true })` for
a durable default, or omit `persistDefault` for a session-only selection.
Use `session.setDefaultModelSelection(model, thinkingLevel)` for a concrete
durable default. Replacing a durable profile commits its materialized role
assignments and cleared ownership together, before publishing the live model.
A newer owner's commit is never overwritten by a stale selection or rollback.

Do not patch `modelProfile.default` independently of `modelProfile.ownership`;
SDK `config.patch` rejects both paths. Invalid persisted ownership remains an
error rather than an inferred profile. If publication fails after an ownership
commit, the durable winner is retained and the requesting session closes;
reopen and inspect the committed state instead of retrying the old mutation.
These are in-process controls, not additional transport mutation authority.

For an SDK model selection (`model.select`) with `scope: "session"`, passing
`preserveGlobalProfile: true` keeps the durable global profile ownership,
`modelRoles`, `task.agentModelOverrides` and `defaultThinkingLevel` unchanged.
It also leaves shared `Settings` and model-registry role bindings untouched, so
sessions sharing those instances and sibling sessions keep their active profile
and effective task roles. The selected model is still recorded as the session's
resume default, canonical variant and `model_selection` default chain, marked as
a preserved global-profile pick so a direct SDK reopen restores the selected
model for that session; only the requesting session's live model changes. The
selected model and explicit `preserveGlobalProfile: true` flag are written together in that
`model_selection` chain entry before the resume-default `model_change`, so an
interrupted append cannot separate the flag from the chain. An older selection's
`identity` string alone never opts into preservation. If the SDK verifies
that a failed bounded managed append was rolled back to the previous transcript,
`model.select` rejects with `preference_failed`. An unverified rollback instead
reports `recovery-required` with `unknown` durability.

If an exact replacement of a plain transcript is confirmed published but a later
sync or cleanup fails, the SDK closes the stale session and reports
`committed-unapplied` with `session` durability and no global version. Reopen the
transcript to inspect the selection rather than retrying the write. Publication
does not guarantee that the directory entry survived a power loss.

Starting a new session in that `AgentSession`,
including after such a reopen, restores the configured global default profile,
its effective default selection (including any configured proxy routing) and its
roles; if profile default candidates cannot resolve, the configured profile
chain is retained for later managed fallback while the Settings default model
executes the first and subsequent requests. The runtime fallback places the
Settings default after those candidates, does not persist it into the profile
chain, and reconsiders candidates skipped as unavailable on later turns; a
profile validation failure such as an unavailable required proxy does not fall
back to the profile's raw selectors, including task routes installed by a sibling
on shared Settings. Restoration keeps the selected entry's explicit thinking
level and rechecks a Settings default changed during resolution before publishing.
Candidates that failed an actual request
remain governed by the managed fallback policy and are not retried by this
reconsideration, so `retry.fallbackRevertPolicy: "never"` keeps the fallback
model sticky; a resolution switch event is emitted only when the active model
actually changes. If a concurrent global profile change occurs
while that restore is in progress, ownership is verified before and after role
preparation and again before the default model and chain are published. Roles
restored by an in-flight restore are temporarily visible in shared `Settings`
until that verification completes; a stale restore then rolls back the override
paths it still owns and publishes neither its model nor its chain, and the
current global default is re-resolved and used. Model role writes claim only the
keys they set, so a reset still clears untouched profile roles. A rollback restores
only overrides still owned by its own revision, preserving a sibling's
same-valued or newer write, and releases the stale session-local profile cache
without clearing shared overrides. If that global profile has not yet been
activated in the process, the new-session boundary activates its runtime role
bindings before restoring the default. If profile ownership keeps changing
through the bounded restore retries, or no usable model can be resolved for the
restore, `newSession()` rejects after adopting the successor identity; the
successor does not record the predecessor's concrete model, keeps its pending
restore state, and rejects requests with a busy error until a later
`newSession()` call succeeds after ownership stabilizes and a usable model
resolves. That retry restores the configured global default profile, chain, and
`model_change`. The pending restore state belongs to that successor: a committed
`switchSession()` to a different session file clears it and admits input for the
restored target, while a cancelled or failed switch that leaves the pending
successor active keeps it blocked.
`preserveGlobalProfile` is rejected with `scope: "global"`, and omitting it keeps
the existing behavior where a concrete session selection supersedes and
materializes a durable profile.

This guarantee covers the SDK selection and a direct SDK reopen
(`createAgentSession` / `SessionManager.open`) that restores the persisted
`model_selection` chain; in both cases `newSession()` restores the configured
global default model and profile rather than the preserved pick. Root CLI startup
and broker `session.resume` apply their startup profile policy after restoring a
session; that startup profile application is a separate contract and may
re-apply the global profile default model on resume, outside this session-local
selection scope.

### Live session task-role selections

`session.setSessionAgentModelSelection(role, model)` selects a concrete available model for `executor`, `planner`, `critic` or `architect` without changing the main model, thinking level or shared `Settings`. These choices last only for the live session: passing `null` removes the session choice and reveals the current inherited profile/configuration. `getAgentModelOverrides()` returns a cloned effective selector map; `hasSessionAgentModelOverride(role)` distinguishes the session-owned source. Real task dispatch, detached task snapshots and eager-delegation prompts consume the same map. Successful explicit profile or session-identity replacement retires choices; failed activation/transition and ordinary configuration refresh preserve them. Default model selection remains the separate durable `setDefaultModelSelection` operation. These are in-process APIs, not new transport mutation authority.

### Automatic session titles

Call `session.generateAutoSessionTitle(text, { signal })` independently at first accepted input, before its first user message is recorded. It reuses SDK model/credential/obfuscation logic and returns `applied`, `skipped` (with a reason), or `failed`; it never changes prompt delivery. Do not seed a display placeholder using a user-sourced name. Existing/manual names win, duplicate generation is coalesced, and session identity/lifecycle changes fence late completion. Hosts must abort their signal synchronously before retiring/replacing the live owner and must recheck ownership before publishing derived metadata. A successful result has committed the SDK title; a redundant application catalog cache can be reconciled from it on reopening. No generation transport operation is implicitly admitted.

### Explicit local embedding ownership

```ts
import {
  createEmbeddedAgentSession,
  createSdkPreferenceControls,
} from "@gajae-code/coding-agent/sdk";

const embedded = await createEmbeddedAgentSession({
  cwd: projectDirectory,
  agentDir: configurationDirectory,
  storage: { managed: true }, // shared terminal/SDK store with verified writer admission
  // An intentionally private local store may use { directory: transcriptDirectory }.
  // To reopen, add storage.file. For a non-catalog control owner use
  // storage: { persist: false }, controlOnly: true.
});
const preferences = createSdkPreferenceControls(embedded.session);
try {
  const outcome = await preferences.selectModel({
    provider: "anthropic", modelId: "selected-model", scope: "session",
  });
  if (!outcome.applied) throw new Error(`Selection requires recovery: ${outcome.application}`);
} finally {
  preferences.dispose();
  await embedded.session.dispose();
  await embedded.releaseResources();
}
```

Desktop sets `requireProjectMcpOptIn: true` for conversation sessions. This keeps native
user MCP registrations available but excludes all project registrations unless the user
explicitly sets `mcp.enableProjectConfig: true` in global settings. This is a global
choice, not a per-workspace approval. Project settings cannot grant that permission.
Until then, project declarations cannot shadow same-named user registrations and the
project `disabledServers` list does not apply. User exclusions still apply.
Other embedders retain their existing policy unless they opt into this restriction.

`storage: { managed: true }` resolves the canonical workspace destination inside the SDK;
applications do not construct managed-writer security contexts. Use
`forkEmbeddedSession({ file, cwd, agentDir, managed: true })` and
`deleteEmbeddedSession(file, { managed: true })` for shared transcripts. Verified
managed deletion precedes tombstone-protected derived-artifact cleanup. A catalog
row whose transcript was already removed still requires live-owner disposal before
being forgotten.

`embedded.branch(entryId)` creates the native selected-entry successor and renews
revision authority only after that factory-owned transition settles. Calling native
identity-changing operations outside this binding does not renew its authority.

`embedded.revise({ entryId, action: "edit", body, images? }, observers?)` edits an
exact prompt within the same factory-owned session. `action: "select"` selects an
exact answered revision without issuing another provider request; remembered
continuations remain SDK-owned. `getEmbeddedPromptRevision(session, entryId)`
returns detached previous/next revision metadata for the existing app controls.
The binding accepts no caller session ID or run capability. Optional acceptance
observers join the canonical preflight/journal boundary; they do not replace native
identity, cancellation, attribution or competing-prompt checks.

For exact presentation across session recreation, persist the public
`captureSessionView(session)` result in the application's existing catalog:
`SdkSessionView = { sessionId: string; leafEntryId: string | null }`. Capture only
settled, idle sessions after transcript persistence, and save before acknowledging
view-changing operations. On reopening the same admitted transcript, call
`await restoreSessionView(session, savedView)` before publishing the session or
replacing catalog metadata. Restore selects that exact cursor without provider
requests or navigation hooks; it does not infer a continuation, edit the transcript,
or fall back to its latest branch. Invalid, missing or foreign targets fail explicitly;
retain the saved descriptor and dispose an unpublished candidate on failure.

The selector is application-owned presentation metadata, not writer admission or
control authority. Keep transcript identity distinct from the application's catalog
ID. Avoid initially tracking an empty new transcript: saving a null cursor there
would hide a later first turn written by the terminal. Once tracking begins, null
means the intentionally viewed empty root. Refresh the descriptor after settled
prompts, revision selection and other transcript mutations, including settled
teardown; a busy capture must never replace the previous saved intent.

A saved view can go stale when another surface continues the transcript. Save the
`held` id from `await readEmbeddedTranscriptTail(session)` together with the view.
On reopen, restore the view only when the transcript's `committed` tail still equals
that saved id; otherwise stay where the transcript opened, at its newest entry, so the
other surface's turns are visible and the next prompt continues them. A view saved without
a tail has no such evidence: restore it unless its position is a strict ancestor of the
`committed` tail (`isEmbeddedAncestor(parentOf, leafEntryId, committed)`, where `parentOf`
returns an entry's `parentId`; the empty root counts as an ancestor of every entry). A strict
ancestor was the end of the transcript when the view was saved, so what follows it was
appended later; a position on another branch was a deliberate choice and is restored. While a session
is open, `committed !== held` means another process appended after this session read
the file. `isEmbeddedAppendRefused(session)` reports the store's lasting refusal of a
stale writer; reopen the transcript to continue. Both read only; neither changes the
session's cursor, entries or writer state. A repeat `readEmbeddedTranscriptTail` call on
the same session costs one `stat`: it reuses the previous full read while the file's device,
inode, size, modification and change times are unchanged and that read held the tail. Any
write changes one of them, so the session's own appends, another process's appends and a
same-size rewrite (even one that restores the modification time) are read in full again.
A read taken within 10 ms of the file's last change (2 s when the filesystem reports
whole-millisecond times) is not reused, because a write in the same timestamp tick could
leave every field equal.

To show a conversation the application does not hold open, for example one it released
so another surface could continue it, call `await readEmbeddedTranscriptHistory(file, leaf?)`.
It parses the transcript without opening a session, taking a writer or rewriting the file, and
returns `{ sessionId, tail, leafId, messages }`. Pass the saved view as
`{ entryId: view.leafEntryId, whenTail: savedHeldTail }` to show the same position a reopen
would: the saved entry while `whenTail` is still the newest entry, otherwise the newest entry.
Without `whenTail`, the saved entry is shown unless it is a strict ancestor of the newest entry,
the same rule as above. It returns `undefined` for an absent, oversized or
unreadable file. The result is display data only; reopen the transcript to continue it.

`createEmbeddedAgentSession` refuses a transcript whose recorded directory is not the `cwd` it
is given ("Session project does not match catalog"). It compares directories, not spellings:
a terminal on macOS records `/var/...` or `/tmp/...` for a project under `/private`, and a
terminal started from a symlinked folder records that folder, and both open for the real path.
An embedding that lists transcripts for a project (`listEmbeddedProjectSessions`) should admit
exactly those for which `pathIdentityKey(recordedCwd) === pathIdentityKey(projectPath)` holds
(`pathIdentityKey` is exported by `@gajae-code/utils`). That is the same test the factory applies,
so a listed transcript always opens.

`createEmbeddedAgentSession` claims the session it opens or creates, under its `owner` surface
(`{ surface: "app" }` for an application the user knows by name; default `sdk`), as
[Sessions open in another process](#sessions-open-in-another-process) describes:
`forkEmbeddedSession` takes the same `owner` for the copy it creates, and reads its source in
place without claiming it, so a held conversation can still be forked. A transcript another
process holds is refused with `SessionHeldError` before anything is written; show it from
`readEmbeddedTranscriptHistory` instead, name the holder with
`sessionOwnerHolderPhrase(error.holder)`, and open it again once `probeSessionOwners` reports
it free. `deleteEmbeddedSession(file, { managed: true, owner })` (or without `managed` for a
transcript in the embedding's own directory) claims the session for the delete and refuses a
held one, with the `SessionHeldError` as the error's `cause`, leaving it as it was. The claim
ends when the session is disposed, and with the process however it ends.

The store's compare-and-append refusal (`isEmbeddedAppendRefused`) stays the backstop for
writers that ownership cannot see (a process in `observe` or `off`, an older gjc, a claim that
failed open, an editor): an append from a position older than the file's newest entry is
refused (`managed_append_identity_mismatch`), and that writer reopens to continue.
`isEmbeddedWriteUncertain` reports the other lasting stop: a write that found the transcript
changed after it wrote (`ManagedCommittedMutationError`) may or may not have landed; reopen the
transcript, and never send that write again on your own. Two refusals stop nothing and wrote
nothing, so the same session can simply try again: `isTranscriptBusy(error)` (another writer
held the transcript lock past the wait; Linux only) and `findSessionOwnershipError(error)`,
which returns the `SessionOwnershipError` (the owners directory failed a safety check; show its
`operatorMessage`). Both find the refusal in the error itself or behind wrappers that only
re-raise it (the same message or machine code), the rule operator text follows. A wrapper that
reports a failure of its own (a rollback that failed), an `AggregateError` of several failures,
or a write whose outcome is uncertain (it may have landed) is not a refusal to retry: the session
may no longer match its transcript.

For any session error shown to a person, `operatorErrorMessage(error, fallback)` gives the
operator text in place of a machine code, after any failure of the wrapper's own. A claim that
cannot lock (Windows, a filesystem without locks, a stalled lock) fails open and raises one
notice per process. Without a sink it goes to stderr, so an embedding whose stderr nobody reads
registers `setSessionOwnershipNoticeSink(message => …)` before its first session opens and shows
the message itself. A session's own notices (a turn that runs without a claim, an automatic
compaction that did not run) arrive as `notice` events on `subscribe`.

**Remote control of an embedding's sessions.** An embedding publishes an SDK endpoint per
session, as the terminal does, when it leaves `sdkHostModeSupported` on (the default). Remote
clients (ACP, `gjc sdk`, chat daemons) then attach through the broker to the process that
holds the session, and their prompts run in the embedding's own `AgentSession`.
- `createEmbeddedAgentSession({ primaryControlSurface: "cli" })` keeps the embedding's UI the
  session's primary control surface. ACP then attaches beside it, does not install its own
  permission provider, and its `session/close` only detaches.
- A process that serves several sessions must not be closed for one of them. Pass
  `initializeUI({ onSessionClose })` to answer a broker `session.close` of the session in place:
  - throw an error with `code: "busy"` to refuse an `ifIdle` close;
  - otherwise resolve, then dispose the session once the SDK calls `onShutdown`.
  Only the endpoint registration of a session with `onSessionClose` carries the broker-private
  close marker, and that registration carries no process identity, so no broker, of any version,
  can verify the process to signal it. The broker closes such a session only through its
  endpoint, never signals the process, and answers `close_refused` when the owner cannot take the
  close. A broker that predates this refuses every close of such a session. Publish endpoints
  only while `brokerSupportsOwnerSessionClose(agentDir)` is true (it starts the broker on demand,
  which can take seconds, so bound the wait and reuse the answer), so a remote close is answered
  by the owner; leave `sdkHostModeSupported` off otherwise.
  The budgets nest: answer the close at once and aim to let go of the session (unregister)
  within 5 seconds; the broker waits 7 seconds for that, inside the client's default 10-second
  request timeout. An owner that lets go later still lets go, but the broker has then answered
  `close_refused`.
- An embedding that sanitizes its own `process.env` names the environment a broker it launches
  starts from with `setBrokerLaunchEnvironment(env)`. The broker outlives the embedding and
  launches hosts for other sessions, which should see the user's environment as a
  terminal-launched broker's hosts do.
- `sdkEndpointAttachedClients(sessionId)` counts the clients attached to the endpoint, leaving
  out observer-only sockets (an idle chat daemon). Use it to keep a session open while a remote
  client is attached. `session.isSdkRunActive` tells whether the run in progress carries a
  remote client's message received through the endpoint, rather than only the embedding's own
  prompts, its queued messages or an extension's turns. It is true from `agent_start` for a run a
  remote prompt started, and from the moment a remote steer or follow-up is consumed into a
  running run; read it at `agent_start` and at `turn_start` to see both.

`initializeUI(options)` binds the host UI through SDK-owned extension initialization;
embedders do not import terminal runtime initialization or completion providers.
`releaseResources()` joins actual session disposal before closing the embedding's
scoped registry/settings. Dispose the session first; a cancellation acknowledgement
alone is not resource-settlement proof. A control-only owner has no transcript or
application catalog row and must be released with the app.

The desktop IPC protocol is app-local UI plumbing, not an alternate agent-control
API. Local adapters use the public SDK services above; managed attachments use
`SessionRouter` query/control operations against their exact owner. RPC/WebSocket
framing remains an internal transport. Frozen diff references, operator operation
IDs, activity references, side-conversation history/cleanup and preference receipts
belong to the SDK, not desktop-local copies. `pending` or `unknown_effect` cleanup
must not be presented as successful provider exit.

The compiled desktop entrypoint has a narrow bootstrap exception: it dispatches the
SDK CLI and shell guardian/supervisor/runtime reentry because SDK children execute
`process.execPath` (the desktop host image). These imports do not manipulate sessions;
`worker-dispatch.test.ts` verifies their authenticated child protocol. Production
controls cannot import coding-agent internals or TUI providers; the desktop-host
source-boundary regression enforces this distinction. Test-only native fixtures may
construct internal owners to exercise public SDK fences; they are not shipped controls.

### Restoring a dynamically discovered model

When you inject `modelRegistry`, the SDK does not refresh it for saved models by default.
If you own a dedicated registry for the session, pass `refreshSavedModelProviders: true`
to allow discovery for missing provider-qualified entries in the saved default chain
(or its scalar equivalent). Discovery uses the session's credential scope after pin
replay and the normal `online-if-uncached` policy. It may contact a provider and
mutate that registry; it does not transfer disposal ownership or enable general
background refresh. With a pinned or AUTO account, the SDK first resolves that account in
the session scope, then waits for registry refreshes already in flight and discards
unverified dynamic entries for the saved provider before the lookup; matching disk cache
entries remain usable. From that cleanup until the saved model is selected, `refresh()` and
`refreshProvider()` calls for other credential contexts on the same registry wait before
queueing. Only online provider discovery for the session's own scope proceeds. Full,
static and offline reloads wait because they can reuse another account's last-known rows.
Custom profile saves, renames and deletes in that window still write `models.yml` and
update the registry's profile list immediately, but do not rebuild the model catalog; the
next catalog reload picks up the write. The last release, including on startup failure,
applies deferred `setScopedSettings()` swaps and queues accepted preset updates before
admitting waiting refreshes. Outside that window settings swaps and profile writes reload
synchronously and preset updates use the normal catalog queue. Late recovery after startup
extensions repeats validation and refreshes displaced provider catalogs.
A provider-setup commit on the same registry (a models.yml write and its offline reload)
keeps its queue slot during this window and runs once the restore releases. A restore
that sees such a commit releases, waits for the reload, and repeats cleanup and
discovery against the committed config. If the latest commit's reload failed or left a
models.yml config error, the restore fails startup instead of using the previous configuration,
until a later commit or full reload succeeds without one. If any commit was pending when the
restore started, was queued after the model was selected, or interrupted its
selection (including a settings fallback or a late recovery after extensions load), the SDK rebinds the exact
selected provider/model to the committed catalog before building the agent. It never
reselects another model there. A discovered model must also be listed by the provider's
current endpoint; if it was not, the SDK fetches that provider's catalog once. Startup
fails if the model is missing, has no current-endpoint listing, is no longer
authenticated, or changed API.
Extensions that hold a restore reservation (`reserveSavedModelRestore`) must not await a
same-scope refresh queued after a commit while they hold it: the commit waits for the
holder and the refresh waits for the commit.
Concurrent opt-in resumes for different scopes take turns.
Explicit model choices, `useCurrentDefault`, and credential selectors without a provider
skip this lookup. Qualify the credential selector to discover models through that account.

### Selection order when `model` is omitted

When no explicit `model`/`modelPattern` is provided:

1. restore model from existing session (if restorable + key available)
2. settings default model role (`default`)
3. first available model with valid auth

If restore fails, `modelFallbackMessage` explains the outcome. Without a usable
explicit key, an unavailable saved credential pin leaves the model unselected
with an actionable diagnostic rather than silently switching model or provider.

### Auth priority

`AuthStorage.getApiKey(...)` resolves in this order:

1. runtime override (`setRuntimeApiKey`)
2. stored credentials in `agent.db`
3. provider environment variables
4. custom-provider resolver fallback (if configured)

An unavailable saved credential pin blocks implicit fallback to another stored
account. An explicit runtime key or literal provider key registered by the
current model registry can override that availability failure without clearing
the unavailable-pin marker. Another registry's key or an `apiKeyEnv` indirection
must not authorize selection of a different stored account.

### Authorization controls and the provider auth catalog

Secure-local hosts register providers through the authorization controls
(`auth.providers.status`, `auth.status`, `auth.start/read/answer/cancel`,
`auth.apiKey.store`, `auth.accounts.list/remove`, `auth.import.discover/apply`;
see [SDK](sdk.md#secure-local-provider-authorization)).
Each status carries the provider's entry from the `@gajae-code/ai` provider
auth catalog (`getProviderAuthDescriptor`): `displayName`, `category`
(`subscription`, `api-key`, `cloud`, `local`, `gateway`, `search-tool`),
`methods` and `desktopHidden?`. `methods` says how the provider registers:

- `signIn` (`browser`, `device`, `key-page`, `email-code`; `manualCodeFallback`
  when a pasted code can replace the browser callback, `manualCodeOnly` when
  the sign-in has no callback and finishes only with the pasted code, as for
  `glm-zcode`);
- `apiKey` (`required`, `validates`, `envVars`, and `replacesSignIn` when the
  provider also signs in). It is absent where a stored key is never used:
  `openai-codex`, `openai-codex-device`,
  `amazon-bedrock`, `perplexity`, `opencodex`, `devin`;
- `endpoint.fields` for values besides a credential (base URL, Azure resource,
  Cloudflare account and gateway);
- `external.hint` for credentials only another tool provides (AWS, gcloud ADC);
- `keyless` for local servers that need no credential.

`canEnroll` requires `methods.signIn`; `canStoreApiKey` requires
`methods.apiKey`. Storing a key replaces every credential of that provider,
signed-in accounts included, because stored keys resolve before sign-ins; when
`replacesSignIn` is set and `credentialKinds` includes `oauth`, ask before
storing.

### Provider setup controls

`ProviderSetupControls` (exported next to `AuthorizationControls`) registers
providers in the session registry's `models.yml`. It is the same trusted,
exact-session service shape: secure-local operations only, one mutation at a
time, closed with its session. Errors carry a fixed `code` and fixed text; keys,
paths, endpoint replies and exception text are not included.

| Operation | Input | Result |
| --- | --- | --- |
| `provider.presets.list` | `{}` | `[{ id, name, description, compatibility, baseUrl, requiresBaseUrl, needsKey, keyStored, provider, configured, configuredBaseUrl }]` |
| `provider.preset.add` | `{ presetId, apiKey?, baseUrl?, replace?, keepStoredKey? }` | `{ provider, saved, credential, catalogRefreshed, catalogStatus? }` |
| `provider.custom.add` | `{ id, displayName?, compatibility, api?, baseUrl, apiKey, models?, discover?, replace?, keepStoredKey? }` | `{ provider, saved, credential, catalogRefreshed, catalogStatus? }` |
| `provider.endpoint.get` | `{ provider }` | `{ provider, fields, values, source, keyless? }` |
| `provider.endpoint.set` | `{ provider, values, keepStoredKey? }` | `{ provider, saved, shadowedBy?, catalogRefreshed, catalogStatus? }` |

- A pasted key is stored in `agent.db` with `credential: store`, replacing the
  provider's stored key. If the provider has signed-in (OAuth) accounts the add
  is refused with `signed_in_accounts` and they are left alone, with nothing
  written. On the local credential store that check is repeated in the same
  transaction as the key write, so a sign-in committed after the add started is
  not replaced either. A broker-backed store can't order that check with another
  client's sign-in, so there a pasted key is refused with `unavailable` before
  anything is written. A preset's key can be stored with `auth.apiKey.store`
  first; a custom provider, which needs a key, is added with the CLI. On a broker,
  any change of a provider's address also counts as moving its key (see
  `keepStoredKey` below). (`gjc setup provider` and the terminal wizard keep replacing
  the provider's credentials as before.) A preset added (or replaced) without a
  key keeps using the keys already stored for it, untouched (checked again under
  the `models.yml` lock). `keyStored` reports a stored key row that is not already
  known to yield nothing; the list runs no `!command`. The add itself resolves a
  `!command` key and refuses one that fails or prints nothing. With no usable
  key, the preset's environment reference is written, and the add is refused
  while `needsKey` is true. `credential`
  reports `stored` when a stored key is used, and `unverified` when the store
  could not be read to tell. `baseUrl` is accepted only for presets with `requiresBaseUrl`.
  `configuredBaseUrl` is the address models.yml holds for a configured preset
  (without userinfo, query or fragment, as `endpoint.get` returns it), so a
  client can prefill it after a reload; null otherwise.
- Custom ids cannot be built-in, preset or catalog ids; a custom id that only
  `models.yml` declares can be replaced. No add or endpoint write touches an id
  an active extension provides (with or without models, even if `models.yml`
  also declares it): that is refused with `invalid_input`.
  `api` is `openai-responses` (default) or `openai-completions` for an OpenAI
  provider, `anthropic-messages` for an Anthropic one; listed and discovered
  models use it. `displayName` is optional (1–120 visible characters) and is
  stored as `displayName` on the models.yml provider entry, so provider status
  and the TUI picker show it after a reload. Replacing a provider without
  `displayName` keeps the entry's existing display name. `discover: true` with
  no `models` listed probes `/v1/models`
  before writing and fails with `discovery_failed` when that finds no models;
  with `models` listed nothing is probed before the write, the add is saved, and
  the catalog fetch after it (see `catalogStatus`) reports whether discovery
  answered.
- An add writes `models.yml` before storing its key. A crash between the two
  leaves `credential: store` with no stored key: the provider fails closed (no
  key is sent anywhere) until the key is entered again (#8202).
- Endpoint providers: `azure-openai` (resource name or URL),
  `cloudflare-ai-gateway` (account and gateway ids), `litellm`, `lm-studio`,
  `ollama`, `llama.cpp`, `vllm`, `sglang`, `omlx` and `rapid-mlx` (both
  loopback-only, by the runtime's loopback rule, which does not keep
  `*.localhost` names). URLs must be https, or http on a loopback host
  (`localhost`, `localhost.`, `*.localhost` or a loopback address, as
  `gjc setup provider` accepts). Most providers get only `baseUrl`. Ollama, llama.cpp,
  vLLM and SGLang also get the `api` and `discovery` entry their discovery
  needs, and `auth: none` while no key resolves. vLLM and SGLang get it only on
  a loopback endpoint. A remote one without a key is saved without it, so it
  needs a key: nothing is requested there until a key resolves for it, and one
  saved with `auth.apiKey.store` binds to that address. A key is stored for the
  address in effect, so the address is saved first. An entry that lists its own
  `models` is the exception: it is refused with `credential_required`, because
  it cannot load without a credential source.
  `auth.start` and `auth.apiKey.store` return `credential_origin_required`
  when there is no single known destination. Local servers can use their
  advertised default. After an origin change, a key bound to the old origin
  still counts as `stored`, but not `configured`, in `auth.status`.
  A key counts only when it resolves: a non-empty
  `apiKey` (the runtime reads it as an env var name if one is set, otherwise as
  the literal key; a `!command` is not run at save time), an
  `apiKeyEnv` variable that is set, a stored key that yields one (a `!command`
  that fails or prints nothing does not, even with `keepStoredKey`; the command
  runs before the `models.yml` lock is taken, and a key row added or changed while
  the lock is held counts as no key), or another credential for the provider
  (environment key, sign-in, and the provider's environment key also when a
  stored key yields nothing, as the runtime falls through to it);
  `credential: store` with no stored key does not. An
  entry that declares a key that doesn't resolve is refused with
  `credential_required` rather than saved without models. Key presence is read by
  reloading the credential store under the `models.yml` lock as the entry is
  written; a key stored after the write is picked up by the next
  `provider.endpoint.set` (`keyless` in `provider.endpoint.get` shows the current
  state). Fields already in the entry and the rest of `models.yml` are kept;
  comments are not. Provider setup, `gjc setup provider` and custom model-profile
  edits write `models.yml` under the same lock and merge into the document as it
  is when they re-read it just before writing; if a change made outside that
  lock has altered the same provider's entry by then, the write is refused with
  `busy` and can be retried. An uncoordinated editor that writes between that
  final re-read and the rename can still be overwritten. A write that waits for
  the `models.yml` lock while the session retires writes nothing.
- Ordinary `models.yml` lock contention returns `busy`. A persistent lock
  returns `settings_locked`; retrying won't help until the lock is cleared.
- `fields` are the provider auth catalog's `methods.endpoint.fields`
  (`getProviderAuthDescriptor` in `@gajae-code/ai`). `values` do not include
  URL credentials or query strings, and a value read back can be written as
  is. `source` reports where each value comes from: `models.yml`, `env` or
  `default`. Azure reads `AZURE_OPENAI_BASE_URL` and
  `AZURE_OPENAI_RESOURCE_NAME` ahead of `models.yml`; a save they override
  returns `shadowedBy: "env"`.
- Adds refuse an existing provider with `already_exists` unless `replace` is
  true. After a write the controls reload the configuration and then fetch the changed
  provider's catalog from its (new) address, so a cached row from its previous
  address or an earlier failed attempt cannot stand in for it; the fetch also
  rewrites the shared model cache other sessions and the terminal read.
  `catalogRefreshed` is true only when that fetch succeeded and listed models.
  A provider discovered through its bundled descriptor keeps no discovery state:
  only a fetch from its configured address counts, never its bundled entries or
  a cached list (a provider with no discovery at all counts its listed models).
  Otherwise the save still stands and `catalogStatus` says why: `unreachable`
  (no answer), `unauthenticated` (no usable key, including a remote vLLM or
  SGLang address saved without a key and not contacted), `empty` (it answered with no
  models), `stale` (fetch failed, an earlier list remains) or `config_error`. Refusal messages are written for people and name
  no request fields.
- `preset.add`, `custom.add` and `endpoint.set` share one rule: saving a
  provider at another origin than its current one, while anything would send
  a credential there, is refused with `credential_rebind_required` before any
  write unless the caller confirms with `keepStoredKey: true`. A credential is:
  - a runtime key override (it outranks even a key pasted in the request);
  - any enabled stored row, usable or not, and the provider's environment key
    (such as `VLLM_API_KEY` or `LITELLM_API_KEY`): a pasted key is stored only
    after the `models.yml` commit, and until then the entry resolves those;
  - without a pasted key: the saved entry's own key or headers (a resolving
    `apiKey` or `apiKeyEnv`, either under `openaiCompat`, any configured header,
    or any header or body field a `requestTransform` adds, since a field's
    purpose can't be told from its name; for an add, the preset's environment
    reference it writes), and the config override.

  So a first LiteLLM preset away from its default address with
  `LITELLM_API_KEY` set asks once. The previous origin is the endpoint in
  effect, with the runtime's precedence: the `models.yml` URL (for
  `endpoint.set` on Azure, its environment URL first), else the runtime's
  endpoint for it (bundled default or `<ID>_BASE_URL`), else the endpoint
  default; when none is known nothing was bound to a host and the save goes
  ahead (first Azure endpoint, a custom id with no endpoint). The check runs
  inside the write's `models.yml` lock after reloading the credential store,
  and again at the commit, where the rename runs under the local credential
  store's write lock, so a key another process stores lands before it (and is
  checked) or after it. With a credential broker another client's key can't
  be ordered with the commit, so there any origin change counts as a move.
- Endpoint URLs can't include a query (`invalid_input`), and `endpoint.set`
  refuses with `unsupported_endpoint` to overwrite a `models.yml` URL that has
  one. An environment URL with a query in effect is shown by `endpoint.get`
  without it, so only writing that shown value back is refused (it would drop
  the query); a different address may still override the environment one.
  Discovery requests to a loopback host (the setup probe and the runtime catalog
  fetch) connect directly rather than through an environment HTTP proxy; other
  hosts keep the proxy, and model requests themselves still follow the proxy
  settings, except Rapid-MLX.

Residuals (known, not handled by these controls):

- Key writers outside these controls (the terminal's `/login`, `auth.apiKey.store`,
  `auth.start`, credential import, other tools writing `agent.db`) do not take
  the `models.yml` lock, but on the local credential store their writes are
  ordered with the commit by the store's write lock: a key committed before the
  rename refuses the move, and a key committed after it is indistinguishable
  from one deliberately saved for the new address, so it is used there.
- On a broker another client's write is not ordered with the commit; there every
  origin change needs confirmation first. Confirmed endpoint moves bind legacy
  unbound credentials to the prior origin and hold a broker-side provider
  credential-write guard through the `models.yml` commit, so concurrent
  originless uploads cannot land between binding and publication. A broker that
  lacks the origin-binding routes is refused with an upgrade-required error.
- On `custom.add` and a keyed `preset.add` such a key is replaced by the new
  key; on a keyless `preset.add` it outranks the preset's environment reference.
- An add writes `models.yml` before storing its key (#8202, above).

## Event subscription model

Subscribe with `session.subscribe(listener)`; it returns an unsubscribe function.

```ts
const unsubscribe = session.subscribe((event) => {
  switch (event.type) {
    case "agent_start":
    case "turn_start":
    case "tool_execution_start":
      break;
    case "message_update":
      if (event.assistantMessageEvent.type === "text_delta") {
        process.stdout.write(event.assistantMessageEvent.delta);
      }
      break;
  }
});
```

`AgentSessionEvent` includes core `AgentEvent` plus session-level events:

- `auto_compaction_start` / `auto_compaction_end`
- `auto_retry_start` / `auto_retry_end`
- `agent_failed` (diagnostic failure for the current attempt; the correlated
  terminal `agent_end` still follows and remains the lifecycle boundary)
- `retry_fallback_applied` / `retry_fallback_succeeded`
- `ttsr_triggered`
- `todo_reminder` / `todo_auto_clear`
- `irc_message`

## Prompt lifecycle

`session.prompt(text, options?)` is the primary entry point.

Failure consumers should handle `agent_failed` as an additive diagnostic event,
not as terminal completion. It carries only the sanitized `{ code, message }`
diagnostic for the correlated attempt — never the raw provider/local error —
so consumers must not depend on provider-specific detail or raw error objects;
continue waiting for `agent_end` before releasing prompt ownership, deadlines,
or transport resources. This ordering also applies when the run is canceled or
enters a maintenance continuation.

Behavior:

1. optional command/template expansion (`/` commands, custom commands, file slash commands, prompt templates)
2. if currently streaming:
   - requires `streamingBehavior: "steer" | "followUp"`
   - queues instead of throwing work away
3. if idle:
   - validates model + API key
   - appends user message
   - starts agent turn

### Queued input lifecycle

Keep admission, consumption, and completion separate when embedding the SDK:

| Session state | Admission | Consumption | Completion |
| --- | --- | --- | --- |
| Fresh or settled idle with an assistant tail | `prompt()` starts a turn; an explicit `followUp` is accepted into the executable queue | The next turn consumes the queued message and normally starts its own run | That run publishes its own terminal `agent_end` |
| Live model/tool loop | `steer` may be consumed by the current run; `followUp` waits for the next turn | The live loop can consume the message before its terminal boundary | The message may share the current run and terminal; it is not necessarily a separate model call |
| Prompt unwind after the Agent loop emitted `agent_end` | An explicit `followUp` is still accepted | The SDK schedules a queued-only successor after the unwind finishes; it is not left waiting for an unrelated prompt | The successor owns a new run and terminal boundary |
| Paused, cancelled, or a non-resumable non-assistant tail | The message can remain queued | No automatic successor is promised until a supported resume/abort path makes the queue deliverable | The admission is not completion; clear/remove the queue or resume it explicitly |
| Existing queued input ahead of a new submission | The new message is ordered behind the existing queue | Queue order is preserved; later plain prompts do not overtake an earlier follow-up | Each consumed message is correlated at its actual dequeue boundary |

`session.waitForIdle()` waits for active Agent work, session settlement, and
continuations that the SDK has scheduled. It is **not** a receipt that every
steering/follow-up queue is empty. Inspect `pendingMessageCounts` or use the
queue APIs when queue state matters. A queued follow-up can also share the
predecessor's run and terminal when the live loop consumes it; do not equate
one accepted submission with one model call or one `agent_end` event.

For generic embedders, prefer an application-owned queue of bounded full turns
submitted through `session.prompt()`, and use `steer`/`followUp` only for live
conversational controls. When a queued control must remain pending until its
exact ownership is known, use `submitUserMessage()`:

```ts
const submission = await session.submitUserMessage("refresh the status", {
  deliverAs: "followUp",
  queuePolicy: "sequential",
  trackSubmission: true,
});

await submission.admitted;
const execution = await submission.execution;
// execution.disposition is "joined-current-run", "promoted-to-run", or "removed".
// For execution, attemptScope identifies the run that owns the terminal boundary.
await submission.terminal;
```

`submissionId` is generated per call, so identical message text remains
independently correlatable. `admitted` resolves only after the exact queue
entry exists. `execution` resolves at same-run consumption, successor-run
promotion, or exact removal. `terminal` resolves at the owning run's
`agent_end` boundary, or immediately for removal. `submission.cancel()` removes
the entry when it is still queued; it returns `false` after execution or
removal. `queuePolicy: "sequential"` preserves FIFO delivery one queued input
at a time, including when the session's configured follow-up/steering mode is
`"all"`.

The ordinary `sendUserMessage` promise retains its delivery-mode-dependent
completion semantics:

- An ordinary idle submission with no `deliverAs` queues nothing and awaits the
  prompt turn, including its terminal completion.
- An explicit queued `steer`/`followUp`, or a submission diverted into a queue
  because a live turn is active, resolves when the submission is admitted to
  that delivery path. Use `submitUserMessage` when later consumption,
  completion, and cancellation must be correlated to one exact submission.

Neither promise is a generic queue-drained receipt. Do not build a generic
embedder contract around internal dispatch or promotion-correlation hooks.

Related APIs:

- `sendUserMessage(content, { deliverAs? })`
- `steer(text, images?)`
- `followUp(text, images?)`
- `sendCustomMessage({ customType, content, ... }, { deliverAs?, triggerTurn? })`
- `abort()`

### Bounded image input and durable acceptance

`createSessionImageInput(session)` returns a generation-owned controller for
canonical user-selected image bytes. Its `prompt(text, images, options)` and
`submitUserMessage(text, images, options)` share the session's image admission
budget; creating another controller does not reset that budget. The queued
method returns the same tracked submission receipt described above.

`dispose()` is permanent: the factory keeps returning that same revoked
controller, and every later `prompt`/`submitUserMessage` on it rejects with
`resource_gone`. Call it only when the session goes away — a newer committed
checkpoint rebinds the live controller on its own.

For direct `prompt` local dispatch, image-bearing extension/custom/MCP slash
commands are rejected before their handler can run or discard the attached
bytes. Queued `submitUserMessage` retains the slash text as queued message
input; it does not execute a local command handler.

Both methods accept `onPreflightAcceptCommit?: () => void | Promise<void>`.
The SDK awaits this callback before admitting the input. A rejected callback
prevents admission, skips `onRunAccepted` and the requested response run, and
releases only that invocation's image reservation. Pre-prompt maintenance can
already have run, including a provider call and transcript entry for compaction. Cancellation and controller ownership are
rechecked after an awaited callback. Use this fence to persist an
embedder-owned delivery record before execution can begin, not as proof that
execution or transcript persistence has happened: subsequent cancellation or
ingress checks can still prevent a run.

Direct `prompt` also accepts `onRunAccepted?: (handle: AttemptRunHandle) => void | Promise<void>`.
It fires only after a run is accepted — after `onPreflightAcceptCommit` resolves
and before `agent_start` and the response provider request — and may fire again for replacement
handles of that same logical run. Errors from `onRunAccepted` are contained by
`AgentSession` and do not fail the prompt.

For a prompt edit, `reviseSession(session, input, runtime)` forwards these two
callbacks from the host-owned `runtime`, never from request input. If a competing
turn lands while the commit callback is pending, the revision refuses the edit
without rolling back that turn. Selecting an existing answer starts no run and
invokes neither callback.

`getEmbeddedPromptRevision(session, entryId)` reads the prompt's zero-based
`index`, sibling `count`, and optional `previous` and `next` entry IDs without
moving the session. Only answered branches are navigation targets. An unanswered
prompt at the current leaf can show navigation to earlier answers, but it is not
a target from another prompt. The helper returns `undefined` for a single choice,
a missing prompt, or a transitioning or disposed session. On an active cold
transcript, branches that cannot use bounded cold activation are omitted,
including branches that would require eager hydration; selecting one directly
returns `invalid_input` without changing the leaf. Re-read it after a
branch change; the result is display metadata, not permission to select a branch.

Retain the original text and attachment payload independently of redacted
presentation DTOs until a correlated outcome is known. `removed` and its
`reason` are meaningful terminal outcomes, not successful delivery. In particular,
`reason: "refused"` records a positive core decision not to start the queued run;
a provider failure after run acceptance is not a refusal. After a
crash without a conclusive receipt, preserve an unknown outcome and require an
explicit user decision; do not automatically replay potentially executed input.

## Tools integration

### Built-ins and filtering

- Built-ins come from `createTools(...)` and `BUILTIN_TOOLS`.
- `toolNames` acts as an allowlist for built-ins.
- Hidden tools (for example `yield`) are opt-in unless required by options.

```ts
const { session } = await createAgentSession({
  toolNames: ["read", "search", "find", "write"],
  requireYieldTool: true,
});
```

### Runtime tool set changes

`AgentSession` supports runtime activation updates:

- `getActiveToolNames()`
- `getAllToolNames()`
- `setActiveToolsByName(names)`

System prompt is rebuilt to reflect active tool changes.

## Discovery helpers

Use these when you want partial control without recreating internal discovery logic:

- `discoverAuthStorage(agentDir?)`
- `discoverContextFiles(cwd?, _agentDir?)`
- `discoverPromptTemplates(cwd?, agentDir?)`
- `buildSystemPrompt(options?)`

## Subagent-oriented options

For SDK consumers building orchestrators (similar to task executor flow):

- `outputSchema`: passes structured output expectation into tool context
- `requireYieldTool`: forces `yield` tool inclusion
- `taskDepth`: recursion-depth context for nested task sessions
- `parentTaskPrefix`: artifact naming prefix for nested task outputs

These are optional for normal single-agent embedding.

## `createAgentSession()` return value

```ts
type CreateAgentSessionResult = {
  session: AgentSession;
  setToolUIContext: (uiContext: ExtensionUIContext, hasUI: boolean) => void;
  modelFallbackMessage?: string;
  lspServers?: Array<{
    name: string;
    status: "ready" | "error";
    fileTypes: string[];
    error?: string;
  }>;
  eventBus: EventBus;
};
```

Use `setToolUIContext(...)` only if your embedder provides UI capabilities that tools should call into.

## Startup performance

`createAgentSession()` runs two background optimizations to overlap I/O with the rest of session setup:

- **Model-host preconnect.** As soon as the model is resolved, the SDK fires a best-effort `fetch.preconnect(model.baseUrl)` so DNS + TCP + TLS + HTTP/2 to the provider's host happens in parallel with tool registry build, and system-prompt assembly. The first real `fetch(...)` then reuses the warm connection, saving 100–300 ms on transcontinental hops (e.g. residential IP → `api.anthropic.com`). `packages/coding-agent/src/sdk/session.ts` triggers it through the `startup.networkPrewarm` runtime service (`packages/coding-agent/src/runtime/network-prewarm-service.ts`); setting `startup.networkPrewarm: false` skips it. If `fetch.preconnect` is unavailable (non-Bun runtime) or the call throws, the optimization is skipped (failures are logged at debug level) — never a hard dependency. Applies to interactive, print, and ACP modes.
- **Conditional LSP warmup.** Startup LSP servers (those returned by `discoverStartupLspServers(cwd)`) are only warmed when **all** of these hold:
  - `enableLsp !== false` on the session options, **and**
  - `options.hasUI === true` (interactive TUI), **and**
  - the `lsp.diagnosticsOnWrite` setting is enabled.

  Print, script, and ACP invocations (`hasUI=false`) skip the warmup entirely: they don't render the warmup status indicator and typically finish before the language servers would stabilize, so warming them just spends CPU parsing big `initialize` responses concurrently with the LLM stream consumer and jitters perceived latency. Tools that actually need an LSP server still spin one up on demand through `getOrCreateClient()` — only the *startup* warmup is skipped. The returned `lspServers` field in `CreateAgentSessionResult` is therefore `undefined` (not an empty array) whenever the warmup branch was bypassed.

## Minimal controlled embed example

```ts
import { createEmbeddedAgentSession, createSdkPreferenceControls } from "@gajae-code/coding-agent/sdk";

const embedded = await createEmbeddedAgentSession({
  cwd: projectDirectory,
  agentDir: configurationDirectory,
  storage: { persist: false },
  toolNames: ["read", "search", "find", "edit", "write"],
  enableLsp: true,
});
const { session } = embedded;
const preferences = createSdkPreferenceControls(session);

session.subscribe((event) => {
  if (
    event.type === "message_update" &&
    event.assistantMessageEvent.type === "text_delta"
  ) {
    process.stdout.write(event.assistantMessageEvent.delta);
  }
});

try {
  await preferences.patchConfig({
    scope: "session",
    patch: { "compaction.enabled": true, "retry.enabled": true },
  });
  await session.prompt("Find all TODO comments in this repo and propose fixes.");
} finally {
  preferences.dispose();
  const cleanup = await Promise.allSettled([
    (async () => session.dispose())(),
    embedded.releaseResources(),
  ]);
  const failures = cleanup.flatMap(result => (result.status === "rejected" ? [result.reason] : []));
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, "Embedding session cleanup failed");
}
```
