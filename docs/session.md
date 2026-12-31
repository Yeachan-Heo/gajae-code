# Session Storage and Entry Model

This document is the source of truth for how coding-agent sessions are represented, persisted, migrated, and reconstructed at runtime.

## Scope

Covers:

- Session JSONL format and versioning
- Entry taxonomy and tree semantics (`id`/`parentId` + leaf pointer)
- Migration/compatibility behavior when loading old or malformed files
- Context reconstruction (`buildSessionContext`)
- Persistence guarantees, failure behavior, truncation/blob externalization
- Storage abstractions (`FileSessionStorage`, `MemorySessionStorage`) and related utilities

Does not cover `/tree` UI rendering behavior beyond semantics that affect session data.

## Implementation Files

- [`src/session/session-manager.ts`](../packages/coding-agent/src/session/session-manager.ts)
- [`src/session/messages.ts`](../packages/coding-agent/src/session/messages.ts)
- [`src/session/session-storage.ts`](../packages/coding-agent/src/session/session-storage.ts)
- [`src/session/history-storage.ts`](../packages/coding-agent/src/session/history-storage.ts)
- [`src/session/blob-store.ts`](../packages/coding-agent/src/session/blob-store.ts)

## On-Disk Layout

Default managed session file location:

```text
~/.gjc/agent/sessions/v2-<52-char-base32-sha256>/<timestamp>_<sessionId>.jsonl
```

The `v2-…` component is a fixed-width SHA-256/base32 digest of the native canonical workspace identity (identity version 1); it is **not** a reversible or injective user-facing encoding. The binding file `.gjc-managed-session-scope.v2.json` records the canonical identity and digest. Existing bindings must be regular, canonically encoded files that agree with the resolved identity; a mismatch or unsafe path fails closed.

Identity is platform-specific:

- POSIX paths and supported local aliases that resolve to the same native directory identity share the same v2 scope.
- On Windows, equivalent supported local path spellings (including drive-letter/case aliases) resolve through the native identity API before the scope is derived.
- UNC/network workspaces are unsupported and return a `network_unsupported` resolution result; no SMB share is needed or assumed by this design.

The default managed writer creates new data only in v2 scopes. It never writes new legacy-layout data. `--session-dir` is an explicit storage/lookup override and is not a request to derive the default managed scope.

### Legacy migration and retention

Legacy encoded directories are discovered only after validating each candidate's header and workspace identity. With `session.directoryMigration: "copy-retain"` (the default), an eligible legacy session is copied into the v2 scope without replacing an existing destination; the legacy source is retained. Set `session.directoryMigration: "disabled"` to leave legacy candidates unmigrated. Migration is lazy and guarded by a managed lock, binding checks, no-follow/owner-only path checks, and source identity validation; conflicts, unsafe artifacts, or changed sources fail rather than guessing.

Migration does not automatically clean up legacy files, copied files, locks, artifacts, or abandoned data. A migration tombstone records a completed/retired source so repeated scans do not reinterpret it as a new migration request; it is not evidence that the old data was deleted. Artifact copying is bounded and rejects symlinks, hard links, excessive depth, file count, or size.

### Security boundary

Managed storage enforces owner-only directory/file security and refuses unsafe symlinks or malformed bindings on the paths it verifies. This is a local storage-integrity boundary, not authentication, authorization, encryption, or a guarantee against a hostile concurrent local actor/race outside the verified operations. Callers must still protect the agent directory and session contents.

Path-backed descendant stores reject a final pathname symlink even when it points to the original directory with the same device and inode. A derived subtree store owns its newly retained native authority: closing the store releases that authority once, and failed construction releases it before returning an error. Directly supplied authorities remain borrowed and caller-owned.

GC retirement receipt publication rejects a candidate exceeding 64 MiB of canonical UTF-8 JSON, including its trailing newline, before candidate codec serialization or receipt-buffer allocation. Strict authority and continuation validation still applies to admitted receipts. Stored committed histories have per-target quotas below, plus a distinct 50,000-entry receipt-directory limit shared by every transcript in one scope; neither limit proves writer quiescence or physical retirement.

Managed artifact rollback removes only the exact captured named artifact or an attempt's issued subtree identity; newly observed `.gjc-*` or `.removing` names are not deletion authority. Attempt cleanup releases its own retained child on every outcome without closing the borrowed parent or independent authorities. Native tree removal can durably detach the exact tree into recovery quarantine and report `cleanup_pending`; direct discard propagates that outcome. At the post-publication staging cleanup boundary, authorized pending cleanup preserves the completed artifact mapping and reservation rather than rolling back published files, including for empty-artifact staged sessions. Publication and identity failures still fail normally. Canonical absence or returned quarantine evidence does not prove physical reclamation or authorize a residue sweep.

Existing cleanup-pending history consumers replay incrementally with fresh per-replay limits: 50,000 inventory entries and receipt reads each, 100,000 charged work units, 64 MiB per receipt and 512 MiB of cumulative receipt bytes. Inventory is admitted before retaining entries, and no-follow descriptor size is admitted before allocation; canonical positive safe-integer attempts replay in numeric, contiguous order. Protocol inspection preserves retained-file authority and reports `managed_gc_journal_capacity_exceeded` rather than treating exhaustion as absence or corruption. The same explicit code survives SDK `session.list` saved-session omission diagnostics. These replay limits do not establish operation-wide nested-work or append admission, independent writer quiescence or physical reclamation.

Each transcript's committed GC retirement history admits at most 50,000 distinct persisted state files and 512 MiB of unique stored receipt bytes, with the same 64 MiB individual-receipt limit. Separately, a scope's shared receipt directory admits at most 50,000 retirement-receipt entries across all transcript targets. Readers, publishers, prepared-target discovery, and protocol inspectors use streamed bounded inventories and no-follow bounded reads; an over-limit target or shared directory fails the whole inspection rather than disappearing from discovery. Replay keeps incremental continuation evidence, checks canonical numeric contiguous attempts, and rejects immutable-field changes or authority expansion, including shrink then reintroduction. Publishers hold a scope-wide lease while admitting the projected new receipt and per-transcript bytes before candidate codec serialization, buffer allocation, or publication, preventing concurrent appends for distinct transcripts from overshooting the shared directory-entry limit. An idempotent nonappend does not consume another stored slot. These stored-history limits are distinct from the fresh per-replay inventory/read/work limits above; no aggregate operation-wide cumulative read, transcript/hash, nested-work, or append-reservation budget is installed. None of these limits establish writer quiescence or physical reclamation.

Leased and read-only GC receipt readers admit stored-history bytes from the original no-follow descriptor's size and link count before allocating receipt buffers. Reads cannot expand beyond that admitted size, and final descriptor and named-file generation checks reject growth or replacement. GC reader cleanup preserves the original capture failure when closing also fails. These checks do not establish operation-wide traversal admission or writer quiescence.

Separately, managed-session descriptor preflight and bounded range reads preserve the original metadata, pathname, or range error when closing their actual file descriptor also fails; close-only errors after a successful read still propagate. This narrow error-precedence behavior does not complete or expand whole-GC inspection capacity, capture, or protocol admission, nor does it imply completion of broader task-owner work.

Read-only receipt reads, discovery calls, and each protocol-inspector invocation separately admit the shared count/collect inventory family within 100,000 work units and 50,000 aggregate physical entry observations. Both passes, unrelated entries, repeated inventories and internal discovery consume the same invocation budget; acquisition, read attempts including EOF/errors, retention and metadata checks reserve work before proceeding. These units are conservative admitted actions, not exact syscall counts or elapsed time. Each stream has a one-entry buffer and closes on refusal; a fresh independent invocation gets a fresh budget. Multiple passes can exhaust admission below 50,000 distinct stored files and report `managed_gc_journal_capacity_exceeded`. Genuine leased receipt reader/publication paths preserve their stored quotas and ownership checks without this new post-publication inspection cap.

Standalone read-only receipt lookup reuses its admitted initial count for final verification only after fresh directory evidence matches. It still performs a fresh collecting stream and checks counts, names, types and final directory evidence. This removes one redundant count-only stream without changing quotas or leased, discovery, protocol-inspector or destructive paths.

This inventory admission does not cover separate cleanup-receipt replay, artifact-manifest or native-tree enumeration, aggregate file reads/hashing/nested work, or future writer reservations before serialization. Existing authority and discovery fences remain required; exhaustion is not absence, reclamation, quiescence or deletion permission.

Discovery retains each processed scope's original binding and receipt inventory, including authenticated absence, until its terminal consistency check. A new populated scope or journal inserted into an already-processed scope causes refusal instead of silent target omission or adoption of newly observed authority. Original readers are closed on success and refusal.

Exchange-placeholder capture and cleanup verification use a bounded native empty-directory proof. It retains no-follow root/parent handles, stops at the first child instead of traversing or hashing foreign payload, and rechecks the original native identity and metadata. An unexpected child or replacement refuses cleanup without changing it. This proof does not establish physical reclamation, revoke live writers, or bound other GC traversal paths.

On Linux filesystems where the exact POSIX ACL xattr operation returns `ENOTSUP`/`EOPNOTSUPP`, GJC treats that result only as proof that the filesystem cannot store that ACL attribute. The ACL gate still requires the same opened object to pass effective-owner, exact `0700` directory or `0600` file mode, safe-type, no-follow traversal, and identity/replacement checks. Permission denial, I/O errors, present or malformed ACL data, and unknown results remain failures. Managed descriptors use close-on-exec and are not delegated as authority to subprocesses. This compatibility rule does not change explicit `--session-dir`, macOS ACL, or Windows DACL policy.

Managed migration-lock release checks its retained descriptor before native security verification. On Linux, a closed or reused descriptor can be replaced only by reopening the same lock file with no-follow, owner-only security and original file identity checks; the original attempt id must still own the lock before its released record is written. A successor or an insecure replacement is never release authority. Repeated release is inert and cannot retire a successor.

Managed replacement receipts bind the exact staging attempt to a publisher (PID,
kernel process incarnation, host, and JS-isolate owner). Both pending-receipt
promotion and canonical-receipt retirement defer to a live or unobservable
publisher. A stopped process is still an owner; age alone is never permission
to reconcile. The publishing isolate releases its local attempt only after the
transaction exits. A different process or isolate requires positive owner-exit
or PID-reuse evidence before recovering its receipt. A foreign host remains
unresolved. Existing orphan receipts still follow the exact receipt-identity
recovery protocol; a missing pending name is accepted only when the canonical
receipt proves the same file object and bytes.

Deploy this protocol at an owner-coordinated checkpoint for every writer and
reconciler sharing a managed scope: older writers do not honor the publisher
field. Updating one binary does not update already-running processes or clear
their latched persistence errors. Preserve live owners, descendants, locks,
transcripts, and ambiguous commit evidence; do not delete guards, refresh an
expected inode blindly, or retry an uncertain write. A successful SDK query is
not a durable-append or recovery verdict.

Blob store location:

```text
~/.gjc/agent/blobs/<sha256>
```

Terminal breadcrumb files are written under:

```text
~/.gjc/agent/terminal-sessions/<terminal-id>
```

Breadcrumb content is two lines: original cwd, then session file path. `continueRecent()` prefers this terminal-scoped pointer before scanning most-recent mtime.

## File Format

Session files are JSONL: one JSON object per line.

- Line 1 is always the session header (`type: "session"`).
- Remaining lines are `SessionEntry` values or v4/v5 append-only patch records. `header_patch` records update header metadata and `entry_patch` records replace a message payload when replay metadata is sanitized.
- Entries and patch records are append-only at runtime; branch navigation moves a pointer (`leafId`) rather than mutating existing entries.

### Header (`SessionHeader`)

```json
{
  "type": "session",
  "version": 5,
  "id": "1f9d2a6b9c0d1234",
  "timestamp": "2026-02-16T10:20:30.000Z",
  "cwd": "/work/pi",
  "title": "optional session title",
  "titleSource": "auto",
  "starredPatchVersion": 1,
  "starred": true,
  "parentSession": "optional lineage marker"
}
```

Notes:

- `version` is optional in v1 files; absence means v1.
- `starredPatchVersion: 1` declares that the transcript can contain standalone star patches. It lets discovery skip star scans for older v5 transcripts while keeping their existing title/cwd patch lookup bounded.
- `starred` is optional and defaults to `false`. `/star` and `/unstar` persist changes through append-only `header_patch` records; writers checkpoint the current star state beside later title/cwd patches so reverse discovery remains bounded. Starring adds no star-aware branch to ID resolution, `--continue`, deletion, or retention pruning and never protects a session. Like every transcript append, the metadata write updates the file's ordinary modification time, which those existing policies may already consume.
- `parentSession` is an opaque lineage string. Current code writes either a session id or a session path depending on flow (`fork`, `forkFrom`, `createBranchedSession`, or explicit `newSession({ parentSession })`). Treat as metadata, not a typed foreign key.

### Entry Base (`SessionEntryBase`)

All non-header entries include:

```json
{
  "type": "...",
  "id": "8-char-id",
  "parentId": "previous-or-branch-parent",
  "timestamp": "2026-02-16T10:20:30.000Z"
}
```

`parentId` can be `null` for a root entry (first append, or after `resetLeaf()`).

## Entry Taxonomy

`SessionEntry` is the union of:

- `message`
- `thinking_level_change`
- `service_tier_change`
- `compaction`
- `branch_summary`
- `custom`
- `custom_message`
- `label`
- `ttsr_injection`
- `session_init`
- `mode_change`
- `mcp_tool_selection`
- `discovered_builtin_tool_selection`

### `message`

Stores an `AgentMessage` directly.

```json
{
  "type": "message",
  "id": "a1b2c3d4",
  "parentId": null,
  "timestamp": "2026-02-16T10:21:00.000Z",
  "message": {
    "role": "assistant",
    "provider": "anthropic",
    "model": "anthropic-model-sonnet-4-5",
    "content": [{ "type": "text", "text": "Done." }],
    "usage": {
      "input": 100,
      "output": 20,
      "cacheRead": 0,
      "cacheWrite": 0,
      "cost": {
        "input": 0,
        "output": 0,
        "cacheRead": 0,
        "cacheWrite": 0,
        "total": 0
      }
    },
    "timestamp": 1760000000000
  }
}
```

Assistant messages may also carry `credentialId`, the opaque row id of the stored credential whose key authenticated the request that produced the message (success, provider error, an abort after the response started, or the partial snapshots seen while streaming). When a usage limit or auth retry moves a turn to another stored account, each persisted message names the row that actually served it. The field is absent when the request used a runtime `--api-key`, a models.yml key, an environment variable, a fallback resolver, or a pi-native gateway bearer, and in session files written before the field existed. Failures raised before or instead of a provider response (a transport exception, an abort before the first event, a local run failure) produce an error message that is also unattributed, including when the provider adapter itself reports the failure. A request counts as answered once the provider streams an event after `start`, completes, or fails with an error that carries an HTTP status (`errorStatus` or `transportFailure.status`) or a structured provider diagnostic (currently minted by the Anthropic adapter), so a 401 or 429 response keeps the row. A failed response that carries none of these, for example a stream-level failure after HTTP 200 before any content, can stay unattributed. It is a non-secret number only; account identity (email, account id) is never written to history. The number is scoped to the auth store that served the request (the local `auth.db` or a remote auth broker), so the same value can name different credentials in different environments; it also appears in session exports and shares. It is never sent to a pi-native gateway or a `streamProxy` server, which strip it from prior assistant messages in the request context. The id is recorded for attribution only and does not change what thinking is replayed; the provider decides what a thinking signature is valid for.

### `model_change`

```json
{
  "type": "model_change",
  "id": "b1c2d3e4",
  "parentId": "a1b2c3d4",
  "timestamp": "2026-02-16T10:21:30.000Z",
  "model": "openai/gpt-4o",
  "role": "default"
}
```

`role` is optional; missing is treated as `default` in context reconstruction.

### `service_tier_change`

```json
{
  "type": "service_tier_change",
  "id": "c1d2e3f4",
  "parentId": "b1c2d3e4",
  "timestamp": "2026-02-16T10:21:45.000Z",
  "serviceTier": "flex"
}
```

`serviceTier` can also be `null`.

### `thinking_level_change`

```json
{
  "type": "thinking_level_change",
  "id": "c1d2e3f4",
  "parentId": "b1c2d3e4",
  "timestamp": "2026-02-16T10:22:00.000Z",
  "thinkingLevel": "high"
}
```

### `compaction`

```json
{
  "type": "compaction",
  "id": "d1e2f3a4",
  "parentId": "c1d2e3f4",
  "timestamp": "2026-02-16T10:23:00.000Z",
  "summary": "Conversation summary",
  "shortSummary": "Short recap",
  "firstKeptEntryId": "a1b2c3d4",
  "tokensBefore": 42000,
  "details": { "readFiles": ["src/a.ts"] },
  "preserveData": { "hookState": true },
  "fromExtension": false
}
```

### `branch_summary`

```json
{
  "type": "branch_summary",
  "id": "e1f2a3b4",
  "parentId": "a1b2c3d4",
  "timestamp": "2026-02-16T10:24:00.000Z",
  "fromId": "a1b2c3d4",
  "summary": "Summary of abandoned path",
  "details": { "note": "optional" },
  "fromExtension": true
}
```

If branching from root (`branchFromId === null`), `fromId` is the literal string `"root"`.

### `custom`

Extension state persistence; ignored by `buildSessionContext`.

```json
{
  "type": "custom",
  "id": "f1a2b3c4",
  "parentId": "e1f2a3b4",
  "timestamp": "2026-02-16T10:25:00.000Z",
  "customType": "my-extension",
  "data": { "state": 1 }
}
```

### `custom_message`

Extension-provided message that does participate in LLM context. `content` can be a string or text/image content blocks, and `attribution` records whether the user or agent initiated it.

```json
{
  "type": "custom_message",
  "id": "a2b3c4d5",
  "parentId": "f1a2b3c4",
  "timestamp": "2026-02-16T10:26:00.000Z",
  "customType": "my-extension",
  "content": "Injected context",
  "display": true,
  "details": { "debug": false },
  "attribution": "agent"
}
```

### `label`

```json
{
  "type": "label",
  "id": "b2c3d4e5",
  "parentId": "a2b3c4d5",
  "timestamp": "2026-02-16T10:27:00.000Z",
  "targetId": "a1b2c3d4",
  "label": "checkpoint"
}
```

`label: undefined` clears a label for `targetId`.

### `ttsr_injection`

```json
{
  "type": "ttsr_injection",
  "id": "c2d3e4f5",
  "parentId": "b2c3d4e5",
  "timestamp": "2026-02-16T10:28:00.000Z",
  "injectedRules": ["ruleA", "ruleB"]
}
```

### `mcp_tool_selection`

```json
{
  "type": "mcp_tool_selection",
  "id": "d2e3f4a5",
  "parentId": "c2d3e4f5",
  "timestamp": "2026-02-16T10:28:30.000Z",
  "selectedToolNames": ["server.tool"]
}
```

### `discovered_builtin_tool_selection`

```json
{
  "type": "discovered_builtin_tool_selection",
  "id": "e2f3g4h5",
  "parentId": "d2e3f4a5",
  "timestamp": "2026-02-16T10:28:31.000Z",
  "selectedToolNames": ["search_tool_bm25"],
  "mutationCorrelationId": "4c2b9c60-20d7-4a18-8d2a-8edc1f892b89"
}
```

`selectedToolNames` is the explicit discovered built-in selection. `mutationCorrelationId` is optional and correlates adjacent MCP and discovered built-in selection records from one mutation.

### `session_init`

```json
{
  "type": "session_init",
  "id": "d2e3f4a5",
  "parentId": "c2d3e4f5",
  "timestamp": "2026-02-16T10:29:00.000Z",
  "systemPrompt": "...",
  "task": "...",
  "tools": ["read", "edit"],
  "outputSchema": { "type": "object" }
}
```

### `mode_change`

```json
{
  "type": "mode_change",
  "id": "e2f3a4b5",
  "parentId": "d2e3f4a5",
  "timestamp": "2026-02-16T10:30:00.000Z",
  "mode": "plan",
  "data": { "planFile": "/tmp/plan.md" }
}
```

## Versioning and Migration

Current session version: `5` for ordinary transcripts and `6` for confined (`filesystemScope: "cwd"`) transcripts.

### v1 -> v2

Applied when header `version` is missing or `< 2`:

- Adds `id` and `parentId` to each non-header entry.
- Reconstructs a linear parent chain using file order.
- Migrates compaction field `firstKeptEntryIndex` -> `firstKeptEntryId` when present.
- Sets header `version = 2`.

### v2 -> v3

Applied when header `version < 3`:

- For `message` entries: rewrites legacy `message.role === "hookMessage"` to `"custom"`.
- Sets header `version = 3`.

### v3 -> v4

Applied when header `version < 4`:

- Sets header `version = 4`.
- Introduces append-only `header_patch` and `entry_patch` records.

### v4 -> v5

Applied when header `version < 5`:

- Sets header `version = 5`.
- Separates MCP (`mcp_tool_selection`) and discovered built-in (`discovered_builtin_tool_selection`) selection authority. The legacy v4 combined built-in field remains readable.
- Patch records replay for v4 and v5 transcripts. A v5-only reader rejects headers with a version greater than 5 before replay.

### Confined transcripts (v6)

Applied when a confined header (`filesystemScope: "cwd"`) has `version < 6`:

- Sets header `version = 6`. The entry format is the v5 format; the version only marks the confinement boundary.
- A v5-only reader rejects versions greater than 5, so an older binary refuses a confined transcript instead of resuming it without confinement.
- A v6 header without `filesystemScope: "cwd"` is rejected. Ordinary transcripts stay v5.

### Migration Trigger and Persistence

- v1-v4 transcripts remain readable without mutation during read-only inspection and strict resume selection. Patch records replay for v4, v5, and v6 transcripts; headers with a version greater than 6 are rejected before replay.
- Mutable loads migrate v1-v4 entries in memory but do not rewrite on read. Migration and the complete v5 rewrite are deferred until the first authorized persistence.
- v5 sessions load without a migration rewrite. Once v5 data exists, do not roll back to a v4 writer: v4 writers cannot preserve v5 selection authority.

### Discovery selection authority

MCP and discovered built-in authority are independent. Constructor `toolNames` establishes authority only for the domain it names; currently essential built-ins remain baseline policy and never become discovered-built-in authority. A list containing only non-essential built-ins does not suppress configured or exact-config MCP defaults, and a list containing only MCP tools does not suppress built-in baselines. An explicit empty list clears both applicable domains. Explicit new-session names and empty clears are persisted as separate domain entries; omitted selections, essential baselines, and configured/exact baselines are not authoritative and are not persisted. Resume reconstructs state without appending authority entries.

A combined activation appends an MCP entry first and a discovered-built-in entry second. Both entries carry the same optional `mutationCorrelationId`; older entries without this field remain valid.
## Load and Compatibility Behavior

`loadEntriesFromFile(path)` behavior:

- Missing file (`ENOENT`) -> returns `[]`.
- Non-parseable lines are handled by lenient JSONL parser (`parseJsonlLenient`).
- If first parsed entry is not a valid session header (`type !== "session"` or missing string `id`) -> returns `[]`.

`SessionManager.setSessionFile()` behavior:

- `[]` from loader is treated as empty/nonexistent session and replaced with a new initialized session file at that path.
- Valid files are loaded, migrated if needed, blob refs resolved, then indexed.

## Tree and Leaf Semantics

The underlying model is append-only tree + mutable leaf pointer:

- Every append method creates exactly one new entry whose `parentId` is current `leafId`.
- The new entry becomes the new `leafId`.
- `branch(entryId)` moves only `leafId`; existing entries remain unchanged.
- `resetLeaf()` sets `leafId = null`; next append creates a new root entry (`parentId: null`).
- `branchWithSummary()` sets leaf to branch target and appends a `branch_summary` entry.

`getEntries()` returns all non-header entries in insertion order. Existing entries are not deleted in normal operation; rewrites preserve logical history while updating representation (migrations, move, targeted rewrite helpers).

## Context Reconstruction (`buildSessionContext`)

`buildSessionContext(entries, leafId, byId?)` resolves what is sent to the model.

Algorithm:

1. Determine leaf:
   - `leafId === null` -> return empty context.
   - explicit `leafId` -> use that entry if found.
   - otherwise fallback to last entry.
2. Walk `parentId` chain from leaf to root and reverse to root->leaf path.
3. Derive runtime state across path:
   - `thinkingLevel` from latest `thinking_level_change` (default `"off"`)
   - `serviceTier` from latest `service_tier_change`
   - model map from `model_change` entries (`role ?? "default"`)
   - fallback `models.default` from assistant message provider/model if no explicit model change
   - deduplicated `injectedTtsrRules` from all `ttsr_injection` entries
   - selected MCP discovery tools from latest `mcp_tool_selection`
   - mode/modeData from latest `mode_change` (default mode `"none"`)
4. Build message list:
   - `message` entries pass through
   - `custom_message` entries become `custom` AgentMessages via `createCustomMessage`
   - `branch_summary` entries become `branchSummary` AgentMessages via `createBranchSummaryMessage`
   - if a `compaction` exists on path:
     - emit compaction summary first (`createCompactionSummaryMessage`)
     - emit path entries starting at `firstKeptEntryId` up to the compaction boundary
     - emit entries after the compaction boundary

`custom`, `session_init`, `service_tier_change`, `mcp_tool_selection`, and `ttsr_injection` entries do not inject model context directly.

## Persistence Guarantees and Failure Model

### Persist vs in-memory

- `SessionManager.create/open/continueRecent/forkFrom` -> persistent mode (`persist = true`).
- `SessionManager.inMemory` -> non-persistent mode (`persist = false`) with `MemorySessionStorage`.

### Write pipeline

Writes are serialized through an internal promise chain (`#persistChain`) and `NdjsonFileWriter`.

- `append*` updates in-memory state immediately.
- Persistence is deferred until at least one assistant message exists.
  - Before first assistant: entries are retained in memory; no file append occurs.
  - When first assistant exists: full in-memory session is flushed to file.
  - Afterwards: new entries append incrementally.

Rationale in code: avoid persisting sessions that never produced an assistant response.

### Durability operations

- `flush()` flushes writer and calls `fsync()`.
- Atomic full rewrites (`#rewriteFile`) write to temp file, flush+fsync, close, then rename over target.
- Used for migrations, `setSessionName`, `rewriteEntries`, move operations, and tool-call arg rewrites.

### Error behavior

- Persistence errors are latched (`#persistError`) and rethrown on subsequent operations.
- First error is logged once with session file context.
- Writer close is best-effort but propagates the first meaningful error.

## Data Size Controls and Blob Externalization

Before persisting entries:

- Large strings are truncated to `MAX_PERSIST_CHARS` (500,000 chars) with notice:
  - `"[Session persistence truncated large content]"`
- Transient fields `partialJson` and `jsonlEvents` are removed.
- If object has both `content` and `lineCount`, line count is recomputed after truncation.
- Image blocks in `content` arrays with base64 length >= 1024 are externalized to blob refs:
  - stored as `blob:sha256:<hash>`
  - raw bytes written to blob store (`BlobStore.put`)

On load, blob refs are resolved back to base64 for message/custom_message image blocks.

## Storage Abstractions

`SessionStorage` interface provides all filesystem operations used by `SessionManager`:

- sync: `ensureDirSync`, `existsSync`, `writeTextSync`, `statSync`, `listFilesSync`
- async: `exists`, `readText`, `readTextPrefix`, `writeText`, `rename`, `unlink`, `openWriter`

Implementations:

- `FileSessionStorage`: real filesystem (Bun + node fs)
- `MemorySessionStorage`: map-backed in-memory implementation for tests/non-persistent sessions

Verified memory deletion rejects owner-bearing transcripts, including replayed header patches, and owner-retirement targets before changing transcript or spill keys. An absent transcript does not prove physical owner retirement; the memory backend cannot execute that protocol. Owner-store opening and deletion-evidence capture also require the final manifest to retain the requested session association, not merely the same owner locator.

`SessionStorageWriter` exposes `writeLine`, `flush`, `fsync`, `close`, `getError`.

Rollback snapshots are authenticated by the issuing live manager; copied, modified, or foreign objects cannot redirect restoration. Explicit persisted-file identity checks support already-admitted cold transcripts above 128 MiB without hashing the entire file: each check requests at most 8,585,217 bytes and compares the canonical pathname, session ID, file identity, size, and modification/change timestamps across bounded reads. This metadata-dependent fingerprint is not whole-file cryptographic coverage or one retained descriptor; unsampled changes preserving every compared field remain outside its detection boundary. Rejected cold restoration leaves the current session installed.

## Session Discovery Utilities

Defined in `session-manager.ts`:

- `getRecentSessions(sessionDir, limit)` -> lightweight metadata for UI/session picker
- `findMostRecentSession(sessionDir)` -> newest by mtime
- `list(cwd, sessionDir?)` -> sessions in one project scope
- `listAll()` -> sessions across all project scopes under `~/.gjc/agent/sessions`

Metadata extraction reads only a prefix (`readTextPrefix(..., 4096)`) where possible.

## Confined Sessions (`--confine`)

`gjc --confine` writes `filesystemScope: "cwd"` and `version: 6` into the session header, so a binary that predates confinement refuses the transcript. Ordinary `--continue`, `--resume`, and the resume picker skip that transcript, and `--confine` resume skips ordinary ones. Session listings classify a v6 header as confined even when a long `cwd` pushes `filesystemScope` past the 4 KiB list prefix, because `version` precedes `cwd` and only confined transcripts are v6; `--continue` then reads such a header in full with the bounded header reader. `--confine` is refused at launch, before any session or `--worktree` worktree is created, on any system without macOS `/usr/bin/sandbox-exec` (Windows and Linux included), because the confined shell and file walks run only under it. The SDK refuses a confined session on Windows: `SessionManager.create`, the confined opens, `confineToCwd`, and `createAgentSession` with a supplied confined manager throw before anything is written (`assertConfinementSupported` in `src/session/session-confinement.ts`). It is also refused with `--mode acp`, because an ACP client opens sessions in directories it chooses and its file and terminal bridge runs outside the sandbox. For the same reason a session host (the SDK broker's, which also serves `gjc acp`) refuses to resume or fork a confined transcript, before it opens or copies it: the host also loads the root's project settings and `.env`. A confined session resumes only through `gjc --confine`. `--continue` reads each candidate's scope from its header prefix before opening it, so an opposite-scope transcript that is too large to open never blocks an older matching one. A missing path resumed with `--confine` is rejected instead of creating an ordinary transcript, and an existing transcript whose header line does not establish a scope is rejected before it is migrated or hydrated. A direct-path resume reads the header scope read-only before opening, so an opposite-scope path is rejected before hydration can rewrite it. Every open path, including session-memory bounded and sidecar reopens, restores the scope from the header, and startup refuses any opened session whose scope differs from the launch flag before tools are built. A `--confine` launch under an inherited lifecycle environment (`GJC_LIFECYCLE_REQUEST_ID`, `GJC_SESSION_ID`) creates its session confined, and startup refuses `--confine` when no confined session was opened. Task children open their transcripts with `SessionManager.open(..., "create")`, and a child of a parent without a session store stays in memory: a missing child transcript is created confined, in an explicit or a managed session directory, with its header written confined from the start, and an existing unconfined one is rejected. A missing child transcript, staged for autorouting preflight or not, is created at the child's validated cwd, and the task executor refuses a child whose session root differs from that cwd or leaves the parent root. `restoreState` refuses a snapshot captured under another filesystem scope or, for a confined session, another root, because the destination's tools were built for its own scope and root.

`--confine` cannot be combined with `--worktree`. A linked worktree stores Git metadata outside the confinement root, so Git would not be able to access it. Launch rejects this combination before reserving or creating a worktree. For the same reason, git in the confined shell works only when the repository's git directory is beneath the root: in a subdirectory of a repository, `.git` is above the root and the shell cannot read it.

In a confined session:

- `read`, `write`, `edit`, and `search`/`find` reject a path whose real target is outside the session root, with one message whether or not anything exists there. The first, lexical check compares the path as written and never follows it; the realpath check reports any lookup error other than a missing name (`EACCES`, `ELOOP`, ...) as the same escape, because through an outside symlink the error would describe outside files. When a `read` path has several spellings (shell-escaped, NFD, macOS screenshot names), only spellings that resolve beneath the root are considered.
- File reads, writes, and patch deletes/directory creation go through `WorkspaceConfinement` (`src/tools/workspace-confine.ts`). This covers the specialized routes too: `read` of images, converted documents, archives, and `:conflicts`; `vim` buffer loads; archive rewrites through `write`; `generate_image` input images; and `telegram_send`, whose sink receives a private copy read through the pinned walk. Helpers in `path-utils.ts` (`openFileInsideActiveWorkspace`, `peekFileInsideActiveWorkspace`, `readFileBytesInsideActiveWorkspace`, `statInsideActiveWorkspace`) take size and bytes from a pinned descriptor. SQLite databases are refused for both `read` and `write`, because SQLite reopens the database, journal, and WAL by path from the unsandboxed gjc process; use `sqlite3` through `bash`. There is one `WorkspaceConfinement` per session root, and it calls descriptor-pinned native helpers (`confinedOpenRead`, `confinedWriteFileAtomic`, `confinedUnlink`, `confinedMkdirAll`). The root's canonical path and directory identity (device and inode) are pinned when the session starts, before the model runs, and a root that cannot be pinned starts no session; each helper opens the root, rejects a descriptor whose identity no longer matches, and walks every component with `openat(..., O_NOFOLLOW)`, so a parent swapped for a symlink after the path check fails the operation instead of redirecting it. Writes go through the pinned parent: a new file is staged beside its final name, a replacement in an owner-only directory there. The staged file is then renamed into place. A destination that another process created or replaced meanwhile is kept and the write fails; a save that lands between that check and the rename is overwritten, as with unconfined writes, and on a volume without an exclusive rename, such as exFAT, so is a file created in that moment. If a failed creation finds another process's file on its staging name and cannot move it back, the error names where that file is kept. A failed creation on a full volume can leave an empty staging file, which the error names. Both reads and writes refuse a file with more than one hard link, a read checking the opened descriptor, because another name for the same file may lie outside the root. The model cannot create such a link (the shell sandbox refuses a hard link to a file it may not write, and the file tools never link). The OS sandbox matches paths, not files, so a link the user or another host process already placed beneath the root would reach the outside file: the shell refuses to run a command while any file beneath the pinned root has more links than names inside it, or while a file under `.gjc` or named `bunfig.toml` has a second name inside the root that the profile's name-based denials do not cover (`confinedShellHardLinkRefusal`); the sandbox refuses to create either kind of link, and the walk worker passes `rejectHardLinks` to the native walker, so `search`, `ast_grep`, and `ast_edit` skip such a file after checking the opened file's link count, and an `ast_edit` apply never rewrites content shared with a file outside the root. The shell's check walks the whole root before each command, so it costs time in proportion to the files beneath the root, and a root holding links into a store outside it, such as a pnpm store linked with `package-import-method=hardlink`, cannot run shell commands until those links are replaced with copies; the refusal names the linked files. The edit tools' existence, size, and generated-file checks and their patch reads go through the same walk (`pathKindInsideActiveWorkspace`, `existsInsideActiveWorkspace`), and so do the TUI's streaming edit preview, `read`'s size and directory check, the base-path lookups of `search`, `find`, `ast_grep`, and `ast_edit` (`statSearchBase`), the `bash` working-directory check, and the planning-phase workflow guard's link-count check. Patch deletes and directory creation are not resolved by name first; `WorkspaceConfinement.unlink` and `mkdir` resolve them. Before a patch writes anything, every entry and every move destination is checked against the write rules below (`assertWritableInsideActiveWorkspace`), so a move out of `.gjc` is refused without leaving a copy behind. `telegram_send` reports a path outside the root, or a link that leaves it, as missing before looking it up, whether or not the target exists. A name that only starts with `..`, such as `..foo`, is an ordinary entry beneath the root. A write's temp name is cut to fit the 255-byte name limit, so a file whose name is near that limit can still be written. A confined edit takes only the in-process path lock: the cross-process `<path>.lock` is created and reaped by pathname from the host. While an `edit` call is still streaming in, the host runs no generated-file pre-check, read-ahead, or early abort for it, because those open the model's path by name before the tool's path check.
- The shell runs like a fresh container that shares only the session directory (`src/tools/confine-sandbox.ts`). The command starts under `/usr/bin/env -i` and a closed-by-default macOS `sandbox-exec` profile. It sees a private home and temp directory that live for the gjc process and are removed on exit (under `gjc-confine-<pid>-*` in the host temp directory; one left by a killed process is removed when the next gjc process creates its own), after every process still running under a profile built for them is killed, so a process a command detached from the shell (`setsid`, a double fork) ends with gjc (a container whose sweep fails is kept, so the next gjc process retries it; a container's parent records its gjc process's incarnation, so a pid reused by another process after a hard kill does not keep its detached processes alive, while a parent whose owner cannot be identified is kept); no host git configuration (`GIT_CONFIG_NOSYSTEM=1`, empty `HOME`); and none of the gjc process environment except locale and terminal names, `PATH` reduced to directories the sandbox can read, and gjc's per-command variables. It may read the OS, `/Applications`, `/Library` (not its keychains), and Homebrew (not `var` or `etc`, except TLS roots), but not `/System/Volumes/Data`, where macOS mounts the user's files beneath `/System`. Its network reach is the operator's choice for the launch (`--confine-network`, below). It cannot read host user files or the shared `/tmp`, signal processes outside the sandbox, read another process's arguments or environment, open `/dev/ptmx` or another terminal's device, or reach the keychain, launchd, LaunchServices, the pasteboard, Apple Events, or host Unix sockets such as `ssh-agent`. It can still look up a host process's name, owner, and parent by process id (`kern.proc.pid.*`), which tools query at startup about their own process. Toolchains installed under the host home directory are not on its `PATH`. The developer tools directory that `xcode-select` selects is on `PATH` ahead of `/usr/bin` when the sandbox can read it, and the `xcrun` cache under the per-user temp directory is read-only, because a cache the model could write would point the `/usr/bin` tool shims at a program of its choosing. `sandbox-exec` itself starts with an empty environment, because it runs unsandboxed until it applies the profile; the command's variables, including any the model chose (`DYLD_*`, `Malloc*`), are set by a second `env -i` inside the sandbox. The profile is built from the root and the private home and temp directory as pinned when they were created, never from a fresh resolution of their names. The sandbox may change anything beneath those three directories, and their own times, modes, and attributes, but it cannot rename, remove, or replace the directories themselves, so it cannot put a link to a host directory in their place; a command is refused if one of them is no longer the directory pinned. It cannot list or read anything beneath `.gjc` at any depth (below). Every command inherits the descriptor of gjc's append-only shell ownership ledger, a host temp file unlinked once the shell is ready, so a command can append to it; gjc bounds what it reads from the ledger and stops the shell when the ledger floods. The `!` shortcut in the TUI and SDK operator controls use the same sandbox. The shell snapshot is not created or loaded for a confined command, because it sources the user's rc file in a separate, unsandboxed shell. Other platforms fail closed. `bash` with `pty: true` is refused, because the PTY launcher starts the configured login shell, and its startup files, before the sandbox.
- Language servers are disabled. A project can declare server plugins (for example a TypeScript server plugin in `tsconfig.json`) that run in the server process, outside the shell sandbox.
- Automatic context discovery (`AGENTS.md` and the other context providers) does not run, because it walks ancestors and opens candidates by pathname. Context files an SDK caller passes to `createAgentSession` are still used.
- `eval`, `python`, and the TUI `$` shortcut are refused, because their kernels run outside the shell sandbox. `/fresh-audit` is refused, because its critic is a separate, unconfined session.
- On macOS, `search`, `find`, `ast_grep`, `ast_edit`, and `read` of a directory run the native walker in a short-lived worker process (`src/tools/confine-walk.ts`) that applies a closed-by-default Seatbelt profile to itself with `sandbox_init` after loading its code, built from the root as pinned and checked, once applied, to still name the pinned directory; a rejected profile reports the reason `sandbox_init` gives. The kernel then refuses every open outside the root, so a file or directory swapped for an outside symlink after the tool's path check yields nothing. Only an `ast_edit` apply may write, and only beneath the root, never to the root's own entry, `.gjc`, or `bunfig.toml`. Beyond its files the worker may only inspect and signal itself and read kernel and hardware values; it reaches no service, network, or other process, and starts no program. Like the shell, it cannot read beneath `.gjc`. `search` matches stream from the worker as they are found. Above the root the worker reads only directory metadata and ignore files (`.gitignore`, `.ignore`, `.rgignore`, `.git`, `.git/info/exclude`); the user's global git excludes are not applied. Without the process sandbox, including on Linux, all five operations are unavailable because another process could replace a checked path before the walker opens it.
- Only audited built-in tools are offered: `read`, `write`, `edit`, `bash`, `search`, `find`, `ast_grep`, `ast_edit`, `monitor`, `job`, `task`, `subagent`, `todo_write`, `ask`, `calc`, `render_mermaid`, `checkpoint`, `rewind`, `cron`, `web_search`, `telegram_send`, `search_tool_bm25`, `goal`, `report_issue`, `yield`, `report_finding`, `report_metric`, and `resolve` (`CONFINED_SESSION_TOOL_NAMES` in `src/tools/descriptors.ts`). Every other built-in tool, including `bisect`, `browser`, `computer`, `debug`, `eval`, `github`, `irc`, `lsp`, `move_session`, `python`, `recipe`, `skill`, `skill_discovery`, and `ssh`, and any tool added later, is withheld, because it runs host processes, reaches host state, or relays to unconfined peers. A withheld built-in that reaches the registry later, such as `ssh` through a `/ssh` reload, is refused when it runs, and the `ssh` reloads do nothing in a confined session. No project MCP server is loaded or connected, whatever `mcp.enableProjectConfig` says: a project MCP file is repository content rather than an operator grant, and its server would run on the host, outside the sandbox, with tools outside this set. The session's MCP manager refuses a server from a project MCP file at every entry point (startup, `/mcp reload`, `/mcp test`, a server restored through the session MCP controls, a reconnect), `/mcp` reads no project MCP file, and an `--mcp-config` file inside the root, outside its `.gjc`, is refused at launch; `createAgentSession` refuses the same for a confined session's `mcpConfigPath` and `additionalExtensionPaths`, whose modules also run on the host. Stdio servers and `!command` config values run in the agent directory, or the home directory, never in the root: launchers such as `npx`, `uvx`, and `python -m` load configuration and code from their working directory. A server whose `cwd` or command path is relative or inside the root is refused. Nothing else that runs on the host with the operator's authority loads implicitly either: the user's own MCP config (`~/.gjc/agent/mcp.json`), extensions listed in settings or found in extension directories, hooks (user hooks and an SDK caller's `hookPaths` alike), and user-installed plugins (with the tools, hooks, MCP servers, and system prompt additions they contribute) are not loaded, because their tools act outside the sandbox (a user filesystem MCP server reads any file). Only grants the operator names for the launch load: `--mcp-config <file>`, and what an SDK caller passes to `createAgentSession` (`additionalExtensionPaths`, `customTools`, an MCP config path or manager); `--extension`/`-e` loads nothing in a local launch, confined or not. A server the operator names in `/mcp` is connected the same way.
- `memory://`, `local://`, `issue://`, and `pr://` are refused; they read state shared with other sessions or run `gh` on the host. `local://` is refused in shell commands too, where resolving it would create directories on the host.
- Models that run their own agent (Devin, and Antigravity with `GJC_AGY_MODE=agent`) are refused: they would work in the root with their own tools, outside the sandbox. Their model discovery and usage checks do not run either.
- A confined launch is refused when `PATH` has an empty or relative entry (an unexpanded `~/bin` is one), or an entry in the root (an active virtual environment or `node_modules/.bin`) or through `/.vol`, `/.nofollow`, or `/.resolve`, because gjc starts host programs by name. It is also refused when a variable that makes programs run code or read settings or credentials names a path in the root, for example `AWS_CONFIG_FILE`, `GOOGLE_APPLICATION_CREDENTIALS`, `ZDOTDIR`, `PYTHONPATH`, `NODE_OPTIONS`, `GIT_SSH_COMMAND`, `EDITOR`, or `TMPDIR`. The variables are `HOST_VARIABLES` in `src/tools/workspace-confine.ts` and the ones a project `.env` may not set for shell commands (`PROJECT_DENIED_SPAWN_ENV` in `packages/utils/src/shell-config.ts`); others are not checked. Those that hold a single path, and the paths in `NODE_PATH` and `DYLD_*`, must be absolute. `BUN_OPTIONS` and `BUN_INSPECT_PRELOAD` must be unset, because gjc's own helpers are Bun programs that start in the root. gjc cannot check how your shell finds `gjc` itself, or the `bun` that a source-installed gjc starts through: do not start it from a shell with an in-root `PATH` entry.
- A confined launch is refused when user configuration lies in the root or is linked into it, for example `~/.zshrc` or `~/.gjc/agent/config.yml` kept in the dotfiles repository gjc is started in. This covers hidden links in the home directory, links up to two levels deep in `~/.config` and `$XDG_CONFIG_HOME` and three levels in the gjc and agent directories (except their `blobs`, `runtime`, and `sessions`), links in `$ZDOTDIR` and `$GH_CONFIG_DIR`, and the usual shell, AWS, gcloud, tmux, git, gh, ssh, Cursor, Gemini, and OpenCode files. A link into the root in a `PATH` directory is refused too when it is named like a program gjc itself starts, such as `gh`, `git`, `tmux`, `bun`, `node`, `python`, `ssh`, or `open`. Not checked: other programs that your configured commands name; files that a configuration file or program reads in turn, such as a script your `.zshrc` sources; and the files in a `ZDOTDIR` missing from gjc's environment, because `~/.zshenv` sets it without exporting it or gjc was not started from zsh. Do not keep those in the root.
- Commands from the user's configuration (the status line command, `completion.notifyCommand`, `!command` values, AWS and Google credential helpers), the external editor, and the Python that voice input runs start in the agent directory instead of the root, whose files could change what they run. This, and the refusal of agent models, holds for the root until the process exits, also for a later ordinary session an SDK embedder opens there.
- `read` of a YouTube URL does not run `yt-dlp`, which would run on the host and load configuration and Python plugins from the root; the page is fetched like any other URL.
- Files that you name yourself in the root are opened through the same pinned walk as the file tools: `@file` arguments, `--system-prompt` and `--append-system-prompt` files, dropped images, and the paths of `/export`, `/todo export`, and `/todo import`. If the model replaced the file or a directory above it with a link to the outside, gjc refuses. As for the model, a file with more than one hard link and anything under `.gjc` cannot be opened this way. An export in the root is not opened in the browser, and `--export` cannot be combined with `--confine`. Paths outside the root work as usual unless they lead through it.
- `rule://` serves only rules that a session confined to the same root loaded.
- The host does not scan the workspace tree, at startup or on later turns, and does not inline `@file` mentions from a prompt or a task assignment, because both open paths by name outside the sandbox. The model reads a mentioned file with its tools.
- `read` and `write` do not use a client's fs bridge (an ACP client or an SDK fs provider), and `bash` refuses a client terminal, because the client opens paths by name outside the sandbox.
- `.gjc` is closed to the model at any depth and under any name the volume folds to `.gjc`. gjc writes session state and reads configuration there from the host by pathname, so file tools refuse to write, delete, or create beneath it, and the shell sandbox denies writes to it. The model cannot read beneath it either: gjc keeps there the transcripts, tool artifacts, and workflow state of sessions run in the directory, and an unconfined one may have recorded files from outside the root, for example a transcript in a project `--session-dir`; and any gjc session started in a directory beneath the root, an unconfined one included, publishes its SDK control endpoint and token in `.gjc/state/sdk`, which drives that session outside the sandbox. The file tools, the shell, and the walk worker refuse to list or read anything beneath `.gjc`; the shell can still see that the directory exists (`git status` warns that it cannot open it and goes on), and a confined session hosts no SDK endpoint itself.
- `bunfig.toml` is read-only to the model in the same way, including a name the volume folds to it, such as one spelled with the `ﬁ` ligature: names are compared after canonical decomposition and full case folding, the way the default macOS volume compares them. A gjc installed from source (`bun install -g`) or run from a checkout is a Bun program. Its shipped entrypoints start Bun with `--config=/dev/null --no-env-file`, so Bun does not read a root `bunfig.toml` or run any code it preloads; the prebuilt binary is built not to read it either. An invocation that bypasses the entrypoint (running Bun directly on the source) can still load a root `bunfig.toml` before gjc starts. A source-run `--confine` launch is also refused when the root already has a `bunfig.toml`, because the model could change the code it preloads. Bun loads that file before gjc can check anything, so the prebuilt binary refuses a root whose `bunfig.toml` has a top-level `preload`, is a link, or cannot be parsed to rule one out: a session confined there could rewrite the preloaded files, which the next source-run gjc or other Bun program started in the root would run on the host. A `bunfig.toml` in a subdirectory still loads when a source-run gjc is started from that subdirectory; use the prebuilt binary there. A source-run gjc also starts its shell supervisor, shell runtime, shell worker, and walk worker with `--no-env-file` and `--config=/dev/null`, so neither a project `.env` (which could set `PI_COMPILED` or a data directory and make them load native code from the root) nor a root `bunfig.toml` and the code it preloads takes effect before the sandbox applies. Those workers load gjc's own source files before their sandbox applies, so a source-run `--confine` launch is refused, and a confined shell command or walk is refused, when gjc's source tree (its worker entry files, `packages/coding-agent/src`, `packages/utils/src`, or the natives) and the root overlap in either direction: the model could rewrite worker code that Bun evaluates on the host (`confineSourceWorkerRefusal` in `src/tools/confine-source-worker.ts`). A walk compares the pinned root, not a fresh resolution of its name. The prebuilt binary carries its workers inside the executable and is not refused.
- Project configuration is ignored, because the model can write the root and the ancestors are outside it. The project settings layer (`.gjc/config.yml`, `.cursor`, `.opencode`, `.gemini`, and every other project-level settings provider) is not loaded, by the CLI or by `createAgentSession` when it builds settings for a confined session manager. Project and ancestor rules (including `RULES.md`), project, ancestor, and custom-directory skills, project prompt templates, project slash commands, project, ancestor, and project-plugin task agents (`.gjc/agents`, `.gemini/agents`), and project plugin overrides (`.gemini/plugin-overrides.json`, which could enable or disable user-installed plugins) are dropped; user-scope and bundled items still load.
- The root's `.env` files are ignored too: the shipped entrypoints pass `--no-env-file`, and the prebuilt binary does not load them. A process whose arguments carry `--confine` before any `--` never installs values from them, including the relaunches inside tmux and by the macOS malloc guard, which pass the flag on. A source-run launch in which Bun itself loaded those files (Bun run directly on the source, without `--no-env-file`) is refused before a session exists, because Bun passes them to every process started without an explicit environment. An SDK embedder has no such flag: it must keep the root's `.env` files out of its own process before it calls `createAgentSession`.
- The host never runs git inside the root, because the model can rewrite `.git/config` there (clean filters, fsmonitor, hooks). The host does not parse git metadata there either (`.git`, `HEAD`, refs), because a model-written `.git` can point at any host file: the status line shows no branch, git status, or pull request, and a task binds to the root with no git identity and refuses a declared `repositoryBinding`. Isolated tasks are refused. Print mode captures no recoverable patch. The exit postmortem and the prompt-deadline autosave skip git. As a backstop, gjc's host git helpers refuse any directory beneath a root that a confined session in the same process has opened, for the life of the process (`hostGitRefusal` in `src/tools/workspace-confine.ts`).
- gjc's session directory must be outside the root, or under its top-level `.gjc`. The agent directory and gjc's user-wide storage (its config root, the data, state, and cache roots that XDG variables may move, plugins, natives, and logs) must be outside the root, `.gjc` included: the agent directory holds credentials, every project's transcripts, and the SDK broker's token, and gjc loads code from that storage, so they do not rely on the name-based rules that close `.gjc` to the model alone; so `gjc --confine` is refused in the home directory while that storage lies beneath it, and a confined launch is never moved out of the home directory the way an ordinary one is. Launch is refused, before a session is opened, when `--session-dir` as given, a transcript named by `--resume`, the agent directory, or that storage lies inside the root, by the path as written or through a symlink, because the model could replace the transcript or gjc's state files there with symlinks that redirect gjc's own reads and writes. Creating a confined session manager, or a confined SDK session, applies the same placement rules to its session directory, transcript, and agent directory, and `setSessionFile` refuses a transcript of the other scope before it migrates or adopts anything. An in-root link to an outside session directory is refused too: the model can re-point it, and the next launch with the same `--session-dir` would follow it.
- A confined session resumes only in its own root: `--confine --resume`, `--continue`, and the picker refuse a confined session recorded for another directory than the one gjc is started in, and a transcript named by path or by id is checked from its header before it is opened or forked, so a transcript whose header the model wrote cannot pick the root and a wrong-root open changes nothing in the store. `/resume` and `switchSession` refuse a transcript confined to another root, and a missing one, before they claim it, so the held-session warning's Fork cannot copy another root's history; a Fork of a held session of this root is confined to it. A confined session never moves to another directory. `move_session` is withheld, and `SessionManager.moveTo` refuses a confined session before it resolves the target, so `/move`, extension, and SDK moves are refused too. A move would re-resolve the root from a name, and the pinned root's identity is what every tool and sandbox profile of the session checks. To work in a subdirectory, start a new `gjc --confine` session there.
- `bash` checks its working directory against the root before looking at it, so the error does not reveal whether an outside path exists, and reports every later failure (missing, not a directory, or swapped after the check) with one message. The tmux self-injection guard, which runs host `tmux`, is skipped; the sandbox already blocks host sockets.

The boundary is not a virtual machine, and it covers what the model can reach through the tools above. Operator grants (an `--mcp-config` server, an SDK caller's `additionalExtensionPaths` module, its `customTools`, host tools an SDK client supplies) run in the gjc process or as host processes, outside the sandbox, with the user's authority: grant only code you would run unconfined. `read` of `agent://` and `artifact://` returns gjc's own subagent outputs and tool artifacts, which live outside the root. The shell's network reach is chosen by the operator for each launch with `--confine-network <none|internet|open>` (`confineNetwork` for `createAgentSession`), never by the model: it is not read from settings or adopted from a transcript, a resume uses the flag it is launched with, and a confined task child, the `!` shortcut, and SDK shell controls use the session's. `none`, the default, allows no IP networking: no connection, no listening socket, and no DNS. `internet` allows IPv4 connections to other hosts and DNS, but no listening socket and no connection to this host, whether through loopback or the host's own network address; other machines on the local network stay reachable. It allows no IPv6, because Seatbelt filters a remote address only as `localhost` or any, and an IPv4-mapped IPv6 address of this host (`::ffff:127.0.0.1`) is not `localhost` to it; clients fall back to IPv4. `open` also allows loopback and listening sockets, so a local service that trusts any local client is reachable from the sandbox. Unix sockets inside the root and the private container work in every mode. In every mode the shell can also list the accounts and groups macOS knows, with their names and home directory paths (`dscacheutil -q user`), because `git`, `ssh`, and `whoami` resolve the current user through the same service. The mode governs only the shell and the processes it starts: host-side tools reach the network as in any session (`read` of a URL, `web_search`, `telegram_send`), and so do operator-granted MCP servers and extensions. The boundary also does not make the root safe to use afterwards: what the model wrote there runs with the user's full authority once something unsandboxed uses it, such as git configuration and hooks (`core.fsmonitor`) run by a shell prompt or an editor, a `.envrc`, editor tasks, or package scripts. The sandbox cannot close this: any directory the model writes can be made a git repository whose configuration runs commands (a bare repository, or a `.git` file naming that directory), and the model's work is ordinary files the user goes on to run. Treat the root as untrusted after a confined session. A process the shell detached runs, still sandboxed, until gjc exits; if gjc itself is killed, the next gjc process to run a confined command kills it. The SDK broker (which also serves `gjc acp`) and its session host refuse a confined resume or fork target from a bounded read of the transcript header, before a host process starts in the root and before the root's project settings or `.env` are read. `report_issue` appends the model's reports to gjc's local tool-issue database, outside the root. Some project-level discovery files (rules, `SYSTEM.md`, slash commands) are still opened on the host before they are dropped; they are read only when they are regular files, so a planted FIFO or device yields nothing.

## Read-only `/btw` and the provider cache prefix

`/btw` is a side question that never changes the main conversation history, running tools, or provider state. Tool calls the model returns alongside its text are never executed. Closing the panel cancels the side request and releases the retained snapshot. Cancelling the main request and cancelling the side request are independent.

The side request uses one of two input paths:

- **A: bounded state projection.** Only user/assistant text and `[tool] name target: ok|error|aborted|running` lines tied to real tool call/result IDs are sent. Targets are limited to per-tool allowlisted fields, and shell commands contribute only the first program name. Raw tool results, full arguments, thinking, and images are never included. After registered secrets are masked, each status line is capped at 192 UTF-8 bytes and all lines at 2048 bytes, dropping the oldest status first. The projection is not evidence for hidden results or earlier changes.
- **C: verified main-prefix extension.** The completed main request's system prompt, tools, and messages are kept, followed by the final assistant answer (including signed thinking) and the side question. Main body settings such as `tool_choice`, thinking, and output budget are unchanged. The side instruction and earlier side exchanges live only in the appended user turn.

C initially covers **the official `api.anthropic.com` endpoint with API-key authentication and automatic prompt cache**. OAuth, OpenAI/Codex, gateways such as OCI/OpenCodex, custom clients or `fetch`, and server-executed tools are outside the verified scope and use A. A running main turn, unpaired tool calls, a changed history/model/credential, or an exceeded cache lifetime, context budget, or lookback limit also use A. The 5-minute/1-hour cache-control lifetime is checked from the request time using the larger of wall-clock and monotonic elapsed time plus a 30-second margin. This eligibility check does not guarantee a server-side cache hit or a billing discount.

Right before the final `fetch` hand-off (after transport transforms such as gzip), the root settings and main message prefix of the C request are compared against the observed main request. A mismatch blocks the request before network I/O. Credentials and URL/header comparison values are kept only as in-process HMACs and are never written to logs or transcripts. When C produces text, only that text is shown; A is called once only when C shows no text. Caller cancellation, timeouts, and errors after partial text never re-answer through A.

## Session ownership

A persisted session is written by one process at a time. A process that opens a session for writing takes a claim on it, a kernel lock on a sidecar under `~/.gjc/runtime/session-owners/`; under the default `session.ownership.mode: enforce`, a second process that tries to write the same session is refused before it writes: a terminal shows a warning that offers Fork (and Continue here when the holder is a host the broker launched), and `-p` or the SDK gets an error that names the holder. Remote clients attach to the owning process through the SDK broker and never write the session themselves — `gjc attach <id>` opens an observer-only live terminal view of a running hosted child, defaults to read-only, and can be switched to explicit controls without taking a writer claim; closing it only detaches. Hosted children can be owned by interactive, print (`-p` with `--allow-persisted-children` when using `--no-session`) and ACP parent sessions; print stdout stays limited to assistant output, and closing the ACP editor socket detaches only that client while the broker-hosted parent session and its children keep their single-writer ownership. The managed store also refuses a write whose expected transcript identity no longer matches the file.

The claims, the modes, the second-writer flow, remote attach, those store checks and the "Another process changed this session's transcript" stop are described in [Session ownership](session-ownership.md).

## Related but Distinct: Prompt History Storage

`HistoryStorage` (`history-storage.ts`) is a separate SQLite subsystem for prompt recall/search, not session replay.

- DB: `~/.gjc/agent/history.db`
- Table: `history(id, prompt, created_at, cwd)`
- FTS5 index: `history_fts` with trigger-maintained sync
- Deduplicates consecutive identical prompts using in-memory last-prompt cache
- Async insertion (`setImmediate`) so prompt capture does not block turn execution

Use session files for conversation graph/state replay; use `HistoryStorage` for prompt history UX.
