# Blob and artifact storage architecture

This document describes how coding-agent stores large/binary payloads outside session JSONL, how truncated tool output is persisted, and how internal URLs (`artifact://`, `agent://`) resolve back to stored data.

## Why two storage systems exist

The runtime uses two different persistence mechanisms for different data shapes:

- **Content-addressed blobs** (`blob:sha256:<hash>`): global storage used to externalize large image base64 payloads and provider image data URLs from persisted session entries.
- **Session-scoped artifacts** (files under `<sessionFile-without-.jsonl>/`): per-session text files used for full tool outputs and subagent outputs.

They are intentionally separate:

- blob storage optimizes deduplication and stable references by content hash,
- artifact storage optimizes append-only session tooling and human/tool retrieval by local IDs.

## Storage boundaries and on-disk layout

## Blob store boundary (global)

`SessionManager` constructs `BlobStore(getBlobsDir())`, so blob files live in a shared global blob directory (not in a session folder).

Blob file naming:

- file path: `<blobsDir>/<sha256-hex>`
- no extension
- reference string stored in entries: `blob:sha256:<sha256-hex>`

Implications:

- same binary content across sessions resolves to the same hash/path,
- writes are idempotent at the content level,
- blobs can outlive any individual session file.

## Artifact boundary (session-local)

`ArtifactManager` derives artifact directory from session file path:

- session file: `.../<timestamp>_<sessionId>.jsonl`
- artifacts directory: `.../<timestamp>_<sessionId>/` (strip `.jsonl`)

Artifact types share this directory:

- truncated tool output files: `<numericId>.<toolType>.log` (for `artifact://`)
- subagent output files: `<outputId>.md` (for `agent://`)

## Resident-text cache boundary (profile-local, not an artifact)

Resident text that is externalized only to keep a live session's memory bounded is not a durable blob and is never part of a session artifact directory, copy manifest, fork, or move.

On supported POSIX hosts, its private root is derived from the session destination's logical profile agent directory (`getResidentCacheRootDir(profileAgentDir)`). The default profile retains the normal XDG cache routing; SDK/custom profiles receive an isolated `<agentDir>/resident-cache` root. The cache-owned root and all active instance directories are owner-only and verified before use.

Each disk-backed resident-store candidate receives a new `i-<nonce>` directory beneath that root. Before its first blob write, it receives a 0600 `owner.json` lease containing its owning PID, process start time (`startTimeMs` when obtainable), and nonce; the directory is 0700. `SessionManager` owns this directory through the resident-store transition seam: `#prepareResidentTextStoreTransition` creates and populates a candidate without changing the installed session, then `#commitResidentTextStoreTransition` swaps the completed store and disposes the predecessor last.

Windows deliberately takes no disk-backed resident-cache path: it installs `MemoryBlobStore`, increments `residentCacheWin32FallbackCount`, and does not create the profile cache root or an instance directory.

Opening a verified POSIX cache root schedules a fire-and-forget lease sweep. A pass re-verifies the root, examines at most 64 `i-*` siblings for no more than 250 ms, and only reaps a dead PID or a provably PID-reused lease. It re-reads the exact owner token before action, quarantine-renames the stale directory with a fresh nonce, then removes that quarantined tree with an `lstat`/no-follow walk so planted symlinks cannot escape the cache boundary.

## ID and name allocation schemes

## Blob IDs: content hash

`BlobStore.put()` computes SHA-256 over the bytes it is given and returns:

- `hash`: hex digest,
- `path`: `<blobsDir>/<hash>`,
- `ref`: `blob:sha256:<hash>`.

No session-local counter is used.

## Artifact IDs: session-local monotonic integer

The flat-file `ArtifactManager` scans names starting with a decimal ID and a dot (excluding `*.meta.json`) and hidden `.artifact-id-{id}` claims on first use. It claims an ID before exposing it and bounds retries when another writer wins.

For a surviving session, `gjc gc --disk --prune` retains the highest numeric claim. If the highest payload ID exceeds all claims, GC also keeps the payload at that ID until a claim covers it. This can retain legacy output bytes. GC does not pick a winner among duplicate payloads with the same ID spelling or remove out-of-range ID evidence. These rules preserve the observed floor only: they cannot reconstruct names lost to an earlier cleanup or establish a safe migration counter.

Legacy disk GC in this build declines session retirement and per-file pruning when a transcript's sibling artifact directory contains `artifact-generation`, `artifacts-v2`, `artifact-issuance`, `next-id`, `+0.shards`, `artifact-checkpoint`, `artifact-binding` or `artifact-work` directly. Offline legacy migration preflight refuses these same names without opening the marker or inferring a counter from the remaining files. Even one damaged or incomplete entry is reason to keep the directory, not proof of ownership. The collector remembers those names for that sibling throughout one pass, even if a marker disappears after the initial listing. It rechecks before removal, but does not lock out concurrent issuers. Keep offline namespaces and witnesses outside legacy discovery and deny old writers and collectors direct access. This check does not update older binaries or change explicit SDK deletion.

For owner-backed session retirement, disk GC records the planned quarantine basename and the artifact directory identity (or absence) in the version 2 `prepared` receipt before detaching anything. Replay checks that name and its `.removing` path without following links. A retained tree, a replacement directory, or a directory created after recorded absence prevents retirement. GC checks the plan again under the journal lock before publishing `artifacts_removed`, and reloads it from `prepared` even when replay starts at a later phase. Version 1 receipts have no detach name: a matching disk-GC or managed-delete artifact quarantine beside the transcript blocks replay, even if it might belong to another session. A quarantine name never authorizes recursive cleanup. While a journal binds a surviving session, the per-file sweep leaves its artifacts alone, including when a later retention policy no longer selects that session. This preserves the directory identity for retry. Both preview and pruning check the exact journal key and the transcript's file identity, so an alternate spelling cannot evade the check. If global owner discovery fails, unrelated ordinary cleanup still requires proof of journal absence in its own scope. Managed per-file pruning takes the same scope lock as journal publication, checks the prepared record under the lock, and withholds deletion if the scope cannot be verified. A new plan must still match its directory when it acquires that lock. The lock coordinates collectors in this build, not arbitrary external writers. Empty `.removing` roots remain subject to the separate empty-directory collector.

Managed GC lock-directory cleanup publishes pinned locks through a private staging inode. On filesystems without no-replace rename support, both a hard-link publish's surplus-link cleanup (identity-checked and limited to require_hard_link) and the single-link direct-unlink fallback unlink by pathname after re-verification; because POSIX has no unlink-by-file-descriptor primitive, both arms retain an inherent same-UID verify-then-unlink pathname window. The single-link fallback is restricted to inert remnants already selected by the managed reaper (`nlink == 1`, no hard-link flags, identity re-verified immediately before unlinkat); it is not used for live lock publications, retained files, or transcripts, keeping its exposure to private inert debris. Before protocol capture, repair may read and reclaim aged single-link quarantine aliases whose decoded destination is a pinned-lock staging name or lock role, bounded to 4096 bytes and only when the destination no longer names that inode; protocol capture then classifies every `locks/` entry and rejects unknown or reaper-quarantine names without reading them. Pinned-lock staging, single-link repair candidates, and single-link reaper quarantine files are bounded to 4096 bytes before hashing or descriptor-bound protocol reads, and oversized entries are rejected before their contents are read. Quarantined hard-link aliases to non-lock destinations are hashed in streaming 64 KiB chunks with identity revalidation rather than buffered into memory. Stranded replacement staging that aliases a published file is hashed as streaming 64 KiB chunks with identity revalidation rather than buffered into memory, because its published target may be a large transcript.

**Offline reservation experiment (Linux only).** `initializeWitnessedArtifactIds` requires an independently issued, fresh pair of private control roots and a unique generation. The two `next-id` records bind the generation, both directory identities and distinct roles (`AID3` local, `AIW3` witness). Existing single-counter readers and writers cannot use either record. `reserveWitnessedArtifactIds` compares the counters, advances the witness first, then advances the local file against its original identity. It returns a range only after both exchanges succeed. A crash between them leaves a mismatch: stop and retain both records, never reseed from surviving payloads or retry an uncertain reservation.

Only verified control exchanges on dedicated Linux owners (`AIW3` and `AID3` counters, `AHC1` active host checkpoint and `AWP1` worker work slot) skip the generic path-based receipt scan and remnant walk. These roots must never be shared with path-backed writers. Unrelated cleanup names are neither interpreted nor removed by those exchanges. Initial issuance (including first creation of `artifact-work`), host activation and standalone controls retain their existing checks. Native recovery in `.gjc-recovery`, including on a new writable open, is separate; the exchange is still synchronous.

`createWitnessedArtifactNamespace` issues a fresh offline namespace using that pair. The parent and child markers carry a `W3:` prefix; an ordinary AID2 receipt cannot reopen it. Direct reservations, the namespace manager and group publications share one sequence. Cloning the private receipt permits read-only verification, not writes. To resume, the trusted caller must supply the separately retained matching witness to `authorizeWitnessedArtifactNamespace` and keep both owners open. Never infer a receipt from a listing or treat an empty directory as proof of freshness. An interrupted issuance leaves a fence, not a reason to retry.

`issueArtifactSession` accepts two exclusively issued empty roots and a trusted session ID. After publishing the namespace it atomically creates a private, fixed-size `artifact-issuance` record in the witness without replacement. The record stores no paths. The caller must independently retain the session-to-root mapping: the checksum binds those inputs to the generation and child identities but does not authenticate an untrusted issuer. Use `readArtifactSessionReceipt` with read-only stores to inspect before opening recovery domains. After a crash, a verified final record allows explicit `resumeArtifactSession` with both retained owners. Missing, mismatched or incomplete evidence means quarantine, never automatic issuance. This checks admission, not continuing ownership or transcript acceptance.

`inspectManagedArtifactAdmission` is a read-only restart check for an owner’s own final transcript, not a nested attempt. Under exclusive offline custody, the host supplies a synchronous lookup of an independently protected checkpoint: session ID, three disjoint directory identities and canonical paths, transcript name and exact file identity including SHA-256, issuance generation, and the exact next ID as a bigint. The check opens only host-approved paths, validates the transcript, repeats the lookup after the asynchronous scan, and verifies the issuance receipt and both counters. A matching older pair cannot pass against a newer checkpoint. Even an advance beyond the checkpoint returns `unknown`; never repair or reseed from this result. `verified` is an observation, not a lease or evidence of group acceptance. This does not create the host checkpoint, prevent rollback of the host itself, or change ordinary session open.

`createHostedArtifactSession` is a separate Linux-only, offline issuer for a **new** session. The trusted host assigns four disjoint, private, fresh roots per session: an independent non-rollback slot, owner, witness, and transcript directory. It claims `artifact-checkpoint` without replacement before issuing either counter. It publishes a header-only version 7 transcript (ordinary readers must refuse it), then a private `artifact-binding` containing the trusted paths, directory identities, session ID, transcript name, generation, and exact receipt and transcript fingerprints. Only the final atomic exchange of the pending claim activates the binding. Never copy, delete, reuse or roll back the slot. An empty directory cannot prove freshness.

`inspectHostedArtifactSession` compares the host binding against caller-supplied handles, never opens paths from persisted metadata, and never treats a partial issue as resumable. Use read-only handles for inspection before opening writable recovery domains. `reserveHostedArtifactIds` checks the range, exchanges the 44-byte host record first, then advances the witness and local controls. A mismatch or incomplete record means quarantine, not retry. A crash after all exchanges can consume an unreturned range. The slot binds the immutable metadata identity and the next ID; it cannot detect rollback of all three controls together. The caller must prevent that rollback and exclude concurrent tree substitution and other writers through delivery. The first-claim race is arbitrated by no-replace publication, not by an emptiness check. Neither the checksum nor this API provides an external trust anchor. These functions do not enable transcript appends, legacy migration, ordinary session open or GC.

`publishHostedArtifactAttempt` is the offline group writer for this four-root layout. Retain a fresh attempt UUID independently before calling. The host stores a domain-separated, immutable `APT1` ticket before exchanging the captured checkpoint. Only that ticket winner may reserve the entire group (including gaps) in host → witness → local order. It never falls back to a second reservation. The owner journal authenticates that range. The writer rechecks the ticket and successor checkpoint during publication and before returning. Do not give the underlying stores to a non-hosted writer: the lower-level paired namespace APIs have no host mapping and cannot enforce this contract.

`prepareHostedArtifactWriter` is a separate **new issuance only** Linux experiment. Supply four fresh, disjoint, privately owned, directly writable provisioning containers under exclusive custody, in the same trust domains as above. The synchronous preparation claims each with a non-namespace `artifact-generation` fence, creates one `writer` child and exposes only read-only child stores. Keep the original containers open. Persist the child identities independently before the single `start` call. The trusted in-process worker checks all four pinned children for security and emptiness before opening any writable recovery domain. It is their first writable owner, not a way to restore a writer from paths. Never write through the outer containers, substitute trees, run GC or use a second writer. A failed preparation or start consumes the allocation: quarantine it.

Retain the issued generation and each fresh attempt UUID independently before publication. One active worker per module and one request at a time; at most 64 slots and 1 MiB total input per request. Publication is off-thread, but preparation, input copies and caller-side authority checks remain synchronous. `close()` stops admission, drains an already dispatched operation and waits for worker exit. A lifetime abort also revokes delivery. Cancellation after dispatch, worker loss or uncertain publication can leave committed data; never retry or reuse IDs. Await closure before releasing custody. A stuck native operation has no hard deadline. No ordinary sessions, search grants or transcript appends are enabled by this experiment.

The worker keeps the local counter open between groups. Each reservation still checks a fresh issuance receipt, the host checkpoint and both counters. After the first exchange it also checks the local recovery directory's identity and permissions before reuse. First use and periodic native cleanup can enumerate recovery entries; this is not a zero-I/O guarantee. Direct one-shot publications do not share this handle. Exclusive custody is still required throughout each operation.

Only the single-flight worker creates `artifact-work` in its private host. Before it creates a ticket bucket or advances any counter, it atomically exchanges that 44-byte slot for the next request (`AWP1`, exclusive end, attempt UUID, count and a generation-bound checksum). The slot stays in place after commit; only a subsequent request on that healthy worker can supersede it. Any publication failure closes the worker. It is a locator, not an acknowledgement, queue, or record of every attempt.

After interruption `inspectHostedWriterWork` takes the pinned target, issued generation and read-only handles. It looks up a single name without enumerating history. `located` identifies the last recorded request, which may predate a dispatch lost before the exchange. Its `inspection` is separate: without a matching reservation and verified group evidence it remains `unknown`, even when the same UUID has a prior commit. A missing, initial or damaged slot, changed authority or torn counter set returns `unknown`. Keep the external attempt list: the slot cannot prove absence, detect rollback of the trusted host or authorize resumption. This does not replace path-backed receipt recovery or change ordinary session writes.

For a known attempt use `inspectHostedArtifactAttempt` with the trusted tuple and read-only handles. Missing host, ticket or journal evidence, contradictory records, a torn reservation, or a journal extending beyond the verified counter means `unknown`. A ticket without a journal may have consumed a range. With a verified journal and consistent remaining evidence, `uncommitted` means only that no commit marker was observed. Neither result permits retry or ID reclamation. Keep the entire host slot, including its ticket tree, outside the rollback domain. Group status is not transcript acceptance, search permission or cleanup authority.

For a hosted group, `recordHostedArtifactAcceptance` records a separate, irrevocable decision **only for a final child transcript**. Supply a fifth independent private root, a different session ID, the exact final current-format transcript identity (including SHA-256) and the committed transaction. The authorized owner must establish that mapping and finish any deferred append before recording. The owner’s v7 header cannot serve as a child transcript. The host stores a domain-separated `AAC1` decision beside the attempt ticket. Keep both outside the rollback domain.

Use `inspectHostedArtifactAcceptance` with read-only handles and a current grant after interruption. Both operations pin the host checkpoint through the transcript scan. Advancing the host during a scan invalidates that observation; a later, consistent reservation does not invalidate an earlier accepted group. Abort the operation’s signal when its grant expires. Revocation cannot undo an immutable link: a rejected write can still be `accepted` on a fresh, authorized inspection. `unknown` never permits retry or deletion. The caller must exclude other writers through delivery and recheck authorization before any subsequent use. This does not enable owner transcript appends, live acceptance or automatic search access.

For an offline attempt, `inspectJournaledArtifactGroupReadOnly` takes a read-only parent, the trusted binding and a separately retained private attempt ticket. It checks the journal and group without opening a writable recovery domain. Keep the ticket out of transcripts and logs. A missing journal gives `unknown`, not permission to retry. `uncommitted` only reports that no commit was observed. Even `committed` does not establish transcript acceptance or authorize cleanup.

`publishPrivateArtifactAttempt` requires a trusted session ID, the issued generation and a fresh logical attempt UUID retained by the caller **before** starting. It captures the manifest and bodies once. The independent witness holds a 136-byte private `APT1` ticket at an address derived from that tuple. The record binds the random group, manifest digest and private journal key to the tuple and original issuance file identity. Only the winner of immutable publication can reserve IDs; even different input for the same attempt collides. Retain the entire witness, including tickets, without rollback, deletion or substitution. A checksum detects damage, not a malicious issuer. Losing a ticket defeats duplicate exclusion; do not retry or regenerate it.

After interruption use `inspectPrivateArtifactAttempt` with the same trusted tuple and read-only stores. It never discovers a current attempt by scanning, and does not return the private ticket. A ticket without a journal cannot distinguish interruption before reservation from a consumed range. Treat either case as `unknown` and preserve the evidence. A committed group still needs separate transcript acceptance. These offline operations neither persist the caller’s attempt identity nor enable live allocation.

`recordPrivateArtifactAcceptance` records a separate, irrevocable **owner decision** offline, under exclusive custody. Supply the exact committed transaction and final managed transcript identity (including SHA-256) only after any deferred metadata append and all approval steps, when withdrawal is no longer possible. The issuer must authenticate the mapping between the attempt and final transcript; a nested transcript can have a different session ID from its artifact owner. The transcript directory must be separate from the namespace and witness. No text mention, artifact reference, or group commit authorizes this decision.

A 36-byte `AAC1` record is linked without replacement beside the private ticket. Its digest binds the issuance, ticket generation, group, transcript directory, direct file name, header ID, file identity and exact validated bytes. After interruption use `inspectPrivateArtifactAcceptance` with read-only stores and the same trusted mapping. Only the matching unchanged file and committed group yield `accepted`. Missing, damaged, replaced or subsequently appended evidence yields `unknown`, not rejection, retry or cleanup authority. Like the ticket, the record depends on a trusted witness that cannot be rolled back. This is not an atomic commit across stores, an attempt discovery mechanism, or a live session writer.

`searchAcceptedArtifacts` searches one offline, final transaction at a time. The trusted caller must supply the exact acceptance mapping and transaction, a **separate** list of up to 64 approved numeric IDs, a required masking policy covering literal and configured plain/regex secrets, and a revocable lease. Neither acceptance nor a transcript mention grants search access. Exclude writers and GC throughout, cancel on revocation, and recheck the lease after any subsequent delivery boundary. Treat snippets as untrusted text. This does not enable search in ordinary live sessions.

For a hosted decision the search target is the final child mapping **with its nested owner**, not a flattened witness mapping. The tool session must identify the child file and session. The host supplies five retained roots and a separate, current search grant. The caller pins the owner checkpoint for the query and rechecks it through wrapped delivery. A later reservation invalidates an in-flight result, not the original approval. Direct callers must check their own lease again at each later use. These bounded host checks run synchronously only for hosted queries; the transcript, bodies and index stay in the worker. A missing or invalid hosted decision never falls back to witness-only approval.

A single independent read-only worker verifies the acceptance decision and complete group before and after the query. This includes checking the transcript and all group members, not indexing them. Only approved, matching, well-formed UTF-8 bodies without NULs up to 256 KiB may enter the disposable in-memory index. Mask raw bodies with the configured plain/regex redactor, then a line-preserving sanitized form, then the display-normalized form before tokenization and slicing, redacting each form to a bounded fixed point and dropping the document if it does not stabilize. Reapply the same redactor to the final excerpt and repeat redact-and-cap until redaction stops changing the bounded snippet (otherwise drop the hit), so slicing cannot create a boundary match. The configured-secret baseline is captured at bind time; binding is refused if it cannot be loaded, and a later policy change or load failure revokes the grant. Numeric and `artifact://` lookups skip indexing and ranking. Full-text queries return up to ten BM25 hits with snippets of at most 512 bytes each. Missing results are not proof of absence. The worker rejects concurrent searches instead of queuing them; it never occupies a regular reader slot or runs on save.

The issuer must keep the parent outside legacy discovery, exclude old writers (including direct-path access) and keep the witness outside the local backup and restore domain. Restoring both records together can roll back both; checksums and separate path names cannot detect that. This primitive neither provisions an independent backup domain nor enables a session writer. Existing live allocation is unchanged.

On Linux, ordinary `ArtifactManager` writes refuse a direct owner with an `artifact-generation` marker and paths at or below an `artifacts-v2` or `.issuing-artifacts-…` directory with an owner or child generation marker. The guard also checks the outer `artifact-generation` marker at or below a provisioning container’s `writer` child, including before the worker starts. The name `writer` alone does not fence a directory. Marker presence is denial evidence, never write authority. The issued manager and its private staging children still use their original lease. The guard checks fixed names without enumerating entries; a path-only writer also resolves the nearest existing ancestor before creation.

This prevents accidental mixing by the current manager, not concurrent path substitution, bind mounts, missing evidence, old binaries, raw filesystem or store operations, or writes through previously returned paths. Continue to isolate offline owners from other writers and GC. No migration is implied.

Allocation behavior:

- file format: `{id}.{toolType}.log`
- claim format: `.artifact-id-{id}`
- IDs are sequential strings (`"0"`, `"1"`, ...) when uncontended; collisions can leave safe gaps,
- resume and same-root multi-manager allocation do not overwrite or create duplicate numeric IDs because claims are scanned and atomically published.

If the artifact directory is missing, scanning yields empty state and allocation first attempts `0`.

### Offline artifact migration evidence

Stop writers and GC first. From a source checkout with a matching native build, inspect one current-format transcript in an existing managed scope:

```sh
bun packages/coding-agent/scripts/inspect-artifact-migration.ts --offline <agent-dir> <workspace-cwd> <session-id>
```

The script does not acquire an exclusive lock. It resolves the owned session, checks its transcript and sibling directory, and reports counts without logging paths or bodies. `artifacts: null` means the directory is absent, not a new session. `observedNextIdLowerBound` is a decimal string derived from surviving filenames. Transcript mentions may be untrusted and are reported separately. Even a successful check returns `allocation: "historical_bound_unproven"`: it cannot restore lost history, initialize a counter, or authorize migration. Invalid or ambiguous evidence produces no report and a nonzero exit. The diagnostic also refuses a matching legacy copy (even after copy-retain), a scope with tombstones, or more than 256 additional discovered legacy directories. It does not open migration receipts to infer which copy to trust.

The offline check walks direct names in the shared transcript directory and its selected artifact sibling. It refuses pending or cleanup replacement receipt names (including malformed and staged names) in either directory, even if the receipt might concern a different transcript. It neither follows those names nor repairs or removes them. Preserve the evidence for recovery under the original storage protocol. This check does not certify that detached remnants, native recovery work or other directories are clean; in particular, leftover `.gjc-receipt-remove-*`, `.gjc-receipt-placeholder-remove-*` and `.gjc-replace-retry-*` names are not refused or certified.

## Agent output IDs (`agent://`)

`AgentOutputManager` allocates IDs for subagent outputs as `<index>-<requestedId>` (optionally nested under parent prefix, e.g. `0-Parent.1-Child`). It scans existing `.md` files on initialization to continue from the next index on resume.

A subagent adopts its parent's `ArtifactManager` (`SessionManager.adoptArtifactManager`), so the whole agent tree — including nested subagents whose own session file lives inside the shared root — writes `<outputId>.md` into one directory and one ID space. The task tool accepts that manager only when the live `ToolSession` proves the exact manager relationship through `isArtifactManagerAuthorized`; `SessionManager` authorizes only its current created, ephemeral, or explicitly adopted manager by object identity. Pathname or session-file containment is never authority, and unrelated or cross-session manager instances are rejected even when their paths are lexically nested.

## Persistence dataflow

## 1) Session entry persistence rewrite path

Before session entries are written (`#rewriteFile` / incremental persist), `SessionManager` calls `prepareEntryForPersistence()` (via `truncateForPersistence`).

Key behaviors:

1. **Large string truncation**: oversized strings are cut and suffixed with `"[Session persistence truncated large content]"`; signature fields (`thinkingSignature`, `thoughtSignature`, `textSignature`) are cleared instead of truncated.
2. **Transient field stripping**: `partialJson` and `jsonlEvents` are removed from persisted entries.
3. **Image externalization to blobs**:
   - image blocks in `content` arrays are externalized when `data` is not already a blob ref and base64 length is at least threshold (`BLOB_EXTERNALIZE_THRESHOLD = 1024`),
   - provider-style `image_url` data URLs are externalized when they start with `data:image/` and contain `;base64,`,
   - image block `data` is stored as decoded binary bytes,
   - provider data URLs are stored as the original UTF-8 data URL string,
   - persisted values are replaced with `blob:sha256:<hash>`.

This keeps session JSONL compact while preserving recoverability.

## 2) Session load rehydration path

When opening a session (`setSessionFile`), after migrations, `SessionManager` runs `resolveBlobRefsInEntries()`.

For message/custom-message image blocks with `blob:sha256:<hash>` and for persisted provider `image_url` fields with blob refs:

- reads blob bytes from blob store,
- converts image-block bytes back to base64,
- converts provider `image_url` blobs back to the original string,
- mutates in-memory entry fields for runtime consumers.

If blob is missing:

- `resolveImageData()` logs warning,
- returns original ref string unchanged,
- load continues (no hard crash).

## 3) Tool output spill/truncation path

`OutputSink` powers streaming output in bash/python/ssh and related executors.

Behavior:

1. Every chunk is sanitized and appended to in-memory tail buffer.
2. When in-memory bytes exceed spill threshold (`DEFAULT_MAX_BYTES`, 50KB), sink marks output truncated.
3. If an artifact path is available, sink opens a file writer and writes:
   - existing buffered content once,
   - all subsequent chunks.
4. In-memory buffer is always trimmed to tail window for display.
5. `dump()` returns summary including `artifactId` only when file sink was successfully created.

Practical effect:

- UI/tool return shows truncated tail,
- full output is preserved in artifact file and referenced as `artifact://<id>`.

If file sink creation fails (I/O error, missing path, etc.), sink silently falls back to in-memory truncation only; full output is not persisted.

### Optional pre-admission spill

`tools.preAdmissionArtifactSpill` is off by default. When enabled, the session can replace an oversized text result with a preview and receipt before building provider context. This is separate from the tool's own truncation. Above the 10 MiB artifact limit the original stays inline: a stored prefix would not match the receipt's full-text digest. If storage fails, is saturated or has not settled within the shared one-second wait, admission keeps the original message unchanged. A late save may still write data but cannot rewrite the admitted message. Replaying the same message object in an `AgentSession` preserves each admission but does not repeat the spill decision; distinct objects with the same tool call ID remain independent. The limit applies per save, not to the entire provider request, and cannot preempt synchronous I/O.

At most two of the eight shared in-flight artifact operations can be optional pre-admission spills. A timeout releases the caller, not the slot; each slot is returned only when its save settles. If all eight slots are occupied, a pathless `OutputSink` whose terminal publication never started keeps its capped raw content. Its owner can explicitly call `dump()` again on the same sink after capacity returns. Calls are serial: await each dump before another push or dump. When the byte limit cuts a UTF-8 character, later chunks count as omitted rather than filling the unused bytes. There is no background retry, command replay or durable queue. Once publication starts, even a timeout or rejection is final for that sink.

## URL access model

## `blob:` references

`blob:sha256:<hash>` is a persistence reference inside session entry payloads, not an internal URL scheme handled by the router. Resolution is done by `SessionManager` during session load.

## `artifact://<id>`

Handled by `ArtifactProtocolHandler`:

- requires active session artifact directory,
- ID must be numeric,
- resolves by matching filename prefix `<id>.`,
- returns raw text (`text/plain`) from the matched `.log` file,
- when missing, error includes list of available artifact IDs.

Missing directory behavior:

- if artifacts directory does not exist, throws `No artifacts directory found`.

## `agent://<id>`

Handled by `AgentProtocolHandler` over `<artifactsDir>/<id>.md`:

- plain form returns markdown text,
- `/path` or `?q=` forms perform JSON extraction,
- path and query extraction cannot be combined,
- if extraction requested, file content must parse as JSON.

Missing directory behavior:

- throws `No artifacts directory found`.

Missing output behavior:

- throws `Not found: <id>` with available IDs from existing `.md` files.

Read tool integration:

- `read` supports offset/limit pagination for non-extraction internal URL reads,
- rejects `offset/limit` when `agent://` extraction is used.

## Resume, fork, and move semantics

## Resume

- The flat-file `ArtifactManager` resumes above surviving payloads and claims using the [artifact ID rules](#artifact-ids-session-local-monotonic-integer).
- `AgentOutputManager` scans existing `.md` output IDs and continues numbering.
- `SessionManager` rehydrates blob refs to base64 on load.

## Fork

`SessionManager.fork()` creates a new session file with new session ID and `parentSession` link, then returns old/new file paths. Artifact copying is handled by `AgentSession.fork()`:

- attempts recursive copy of old artifact directory to new artifact directory,
- missing old directory is tolerated,
- non-ENOENT copy errors are logged as warnings and fork still completes.

ID implications after fork:

- if copy succeeded, artifact counters in new session continue after max copied ID,
- if copy failed/skipped, new session artifact IDs start from `0`.

Blob implications after fork:

- blobs are global and content-addressed, so no blob directory copy is required.

## Move to new cwd

`SessionManager.moveTo()` renames both session file and artifact directory to the new default session directory, with rollback logic if a later step fails. This preserves artifact identity while relocating session scope.

## Failure handling and fallback paths

| Case                                                     | Behavior                                                              |
| -------------------------------------------------------- | --------------------------------------------------------------------- |
| Blob file missing during rehydration                     | Warn and keep `blob:sha256:` ref string in-memory                     |
| Blob read ENOENT via `BlobStore.get`                     | Returns `null`                                                        |
| Artifact directory missing (`ArtifactManager.listFiles`) | Returns empty list (allocation can start fresh)                       |
| Artifact directory missing (`artifact://` / `agent://`)  | Throws explicit `No artifacts directory found`                        |
| Artifact ID not found                                    | Throws with available IDs listing                                     |
| OutputSink artifact writer init fails                    | Continues with tail-only truncation (no full-output artifact)         |
| No session file (some task paths)                        | Task tool falls back to temp artifacts directory for subagent outputs |
| Non-persistent session (`persist=false`)                 | `saveArtifact` lazily creates a temp artifact directory; content is read back from disk, never retained in memory |

## Binary blob externalization vs text-output artifacts

- **Blob externalization** is for image payloads inside persisted session entry content and provider image data URLs; it replaces inline payload strings in JSONL with stable content refs.
- **Artifacts** are plain text files for execution output and subagent output; they are addressable by session-local IDs through internal URLs.

The two systems intersect only indirectly (both reduce session JSONL bloat) but have different identity, lifetime, and retrieval paths.

## Implementation files

- [`src/session/blob-store.ts`](../packages/coding-agent/src/session/blob-store.ts) — blob references, verified resident-cache instance leases, bounded GC, hashing, put/get, and externalize/resolve helpers.
- [`src/session/artifacts.ts`](../packages/coding-agent/src/session/artifacts.ts) — session artifact directory model and numeric artifact ID/path allocation.
- [`src/session/streaming-output.ts`](../packages/coding-agent/src/session/streaming-output.ts) — `OutputSink` truncation/spill-to-file behavior and summary metadata.
- [`src/session/session-manager.ts`](../packages/coding-agent/src/session/session-manager.ts) — persistence transforms, resident-store prepare/commit ownership, blob rehydration on load, and session fork/move interactions.
- [`src/session/agent-session.ts`](../packages/coding-agent/src/session/agent-session.ts) — artifact directory copy during interactive fork.
- [`src/internal-urls/artifact-protocol.ts`](../packages/coding-agent/src/internal-urls/artifact-protocol.ts) — `artifact://` resolver.
- [`src/internal-urls/agent-protocol.ts`](../packages/coding-agent/src/internal-urls/agent-protocol.ts) — `agent://` resolver + JSON extraction.
- [`src/sdk/session.ts`](../packages/coding-agent/src/sdk/session.ts) — internal URL router wiring and artifacts-dir resolver.
- [`src/task/output-manager.ts`](../packages/coding-agent/src/task/output-manager.ts) — session-scoped agent output ID allocation for `agent://`.
- [`src/task/executor.ts`](../packages/coding-agent/src/task/executor.ts) — subagent output artifact writes (`<id>.md`) and temp artifact directory fallback.
