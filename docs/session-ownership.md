# Session ownership

One persisted session is written by one process at a time: its owner. Every other process that wants the session either attaches to the owner through the SDK broker (remote control), forks it into a new session, or, when the owner is a host the broker launched, takes it over with **Continue here**. The managed session store keeps its own checks underneath, for writers that ownership cannot see.

## Implementation files

- [`src/session/session-ownership.ts`](../packages/coding-agent/src/session/session-ownership.ts): claims and probes over the native `FileLock`.
- [`src/session/session-ownership-mode.ts`](../packages/coding-agent/src/session/session-ownership-mode.ts): `session.ownership.mode` and the `GJC_SESSION_OWNERSHIP` override.
- [`src/session/session-owner-holder.ts`](../packages/coding-agent/src/session/session-owner-holder.ts): holder records, `SessionHeldError` and the warning text.
- [`src/session/internal/session-claim-set.ts`](../packages/coding-agent/src/session/internal/session-claim-set.ts): `SessionClaimSet`, the per-manager claims, and the one refusal decision (`claimRefusal`).
- [`src/session/session-handover.ts`](../packages/coding-agent/src/session/session-handover.ts): Continue here (`checkSessionHandover`, `handOverSession`).
- [`src/modes/components/session-held-warning.ts`](../packages/coding-agent/src/modes/components/session-held-warning.ts): the held-session warning.
- [`src/sdk/broker/lifecycle.ts`](../packages/coding-agent/src/sdk/broker/lifecycle.ts): the broker's resume attach-or-wait.
- [`src/session/internal/managed-session-storage.ts`](../packages/coding-agent/src/session/internal/managed-session-storage.ts) and `crates/pi-natives/src/recovery_fs.rs`: the managed store's compare-and-append and transcript lock.

## Claims

A process that opens a persisted session for writing takes a claim on it: a kernel lock on a sidecar under `~/.gjc/runtime/session-owners/`, with a small holder record beside it. The lock ends when the holder exits, however it exits, so a crashed or killed `gjc` leaves no lock behind. The sidecar file stays when the claim ends. A claiming gjc records the session's transcript path in the sidecar when its claim lands, with its writes (the first one included, once it is on disk), when the session closes, and whenever the session's transcript path changes (a move or a relocation), and only once the file there names that session in its header; every claim also refreshes the sidecar's modification time. Every claim also checks after locking that the sidecar it locked is still the one on disk. Together these let a later version remove the sidecars of deleted sessions safely; nothing removes them yet, because gjc versions from before this change (releases and nightly or dev builds alike) do not make that check, and one of their processes that opened a sidecar just before it was removed would keep a lock no other process sees. Until then one `.session-owner` sidecar stays per session ever opened. Do not delete sidecars by hand while gjc runs, for the same reason: a deleted sidecar lets a second process lock a new one for the same session. `gjc doctor` warns only above 100,000 of them. Remote clients (ACP editors, `gjc sdk`, the notification daemons) attach to the endpoint of the process that owns the session and never claim. When no process is running the session, the host the broker launches for it is that owner and claims it as `sdk-host`.

The lock is the truth; the holder record (surface, pid, host, gjc version, claim time) only labels it for warnings. A session this process already holds is shared by its later claims instead of being refused.

## Modes

The global setting `session.ownership.mode` decides what claims do:

| Mode | Behaviour |
| --- | --- |
| `off` | No claims and no lock calls. The process is invisible to other processes' claims. |
| `observe` | Claims, releases and counts. A session that another process already holds is counted as a conflict and opened anyway: nothing is refused and no warning is shown; the log records it. Both processes then write the session directly, as in every mode: in gjc's own session storage, the one whose copy of the transcript is out of date stops saving with "Another process changed this session's transcript" before its next write ([the operator stop](#the-operator-stop)); a session opened by path (`--resume <file>`) or kept in a `--session-dir` has no such check, and both append. A broker resume of a held session waits briefly for the holder's endpoint first ([below](#remote-control-attaches-through-the-broker)). |
| `enforce` (default) | Claims as `observe` does, and a session another process holds is not opened for writing ([below](#a-second-writer)). |

A claim that cannot lock fails open: the session opens without a claim, the attempt counts `fail_open` and one of `fail_open_unsupported_platform`, `fail_open_enolck`, `fail_open_enotsup`, `fail_open_timed_out` or `fail_open_other`, and the writes that follow are not counted as `write_without_claim`. Under `enforce` the first claim that fails open in a process says so, once per process (once per install for an unsupported platform such as Windows): `gjc can't check whether other processes have sessions open on this system (<reason>). Sessions open as before.` The TUI shows it as a warning (on stderr at exit if the TUI never started); every other surface (`-p`, ACP, SDK hosts and embeddings) writes it to stderr, never stdout. `observe` and `off` stay quiet. A lock timeout at turn start has its own notice instead (below). On Windows there is no native lock yet, so every claim fails open, even under the default `enforce`: nothing is refused, the notice above is shown once per install, and `gjc session owners` is always empty. A lock timeout (a stalled network filesystem, for example) skips that one claim only: the next claim tries again.

Subagent sessions never claim.

## A second writer

Under `enforce`, a session open for writing in another process is refused before anything is written to it:

- `gjc -p --resume <id>` and `gjc -p --continue` (when the newest session is held) print the holder and a `gjc -p --fork <id>` command on stderr and exit non-zero, before any model call. The command repeats a transcript path, quoted for the shell, or adds `--session-dir`, so it finds the same session. Without a terminal, an interactive `gjc --resume <id>` refuses the same way.
- In a terminal, `gjc --resume <id or path>`, the `--resume` picker and `/resume` inside the TUI show a warning that names the holder (`This session is open in another process … another terminal (pid N)`), with **Fork into a new session** and **Cancel**. Fork copies the conversation into a new session in the current folder, reading the held one in place, and continues there; the original is untouched. Cancel exits at launch, returns to the list in the picker, and keeps the current session for `/resume`. At launch the warning comes before the "different project" question, which Fork also answers. The picker marks rows another process holds (`• in terminal`).
- Starring, unstarring or deleting a held session from the `--resume` picker or `/resume` refuses with `Can't star this session: it is open in another terminal (pid N).` and leaves the transcript as it was. So do `SessionManager.dropSession` and the broker's `session.delete` (ACP `session/delete`, `gjc sdk`) for a held session, even one with no live index row, such as a `gjc -p` run or an embedding; the broker answers `live_session`, the code it already returns for a live row, with that message and the holder. The refusal is not stored, so a retry with the same idempotency key deletes once the holder is gone. Each such write claims the session only for the write itself. A session this process holds, such as the current one, is its own and is never refused.
- When the holder is a host the broker launched (its index row carries a lifecycle request id: a session created or resumed by ACP, Telegram, the coordinator or `gjc sdk`), the warning also offers **Continue here**. It asks the broker to close that host only between turns (`session.close` with `ifIdle`), waits for the host to exit, and opens the session in this terminal. Clients attached to the host do not block it; they re-attach through the broker to this terminal's endpoint, and an ACP client's next prompt runs here without `session/load`. A host that is running a turn or holds a work lease refuses, and the warning shows again with `The session is running a turn; try again when it finishes.` Continue here is never offered when the holder is another terminal, the app or an embedding.
- The close request gives the broker at most 30 seconds, across a graceful stop, SIGTERM and SIGKILL. When Continue here does not go through, the warning shows again with the reason:
  - `The session is running a turn; try again when it finishes.` (the host is busy);
  - `The session host could not be closed (<code>).` (the broker refused the close with that code);
  - `The session host could not be reached to close it.` (the close request failed);
  - `The session index could not be updated to hand the session over.` (the generation-0 fence row below could not be written);
  - `The session host closed, but this terminal could not claim the session.`, or the claim's own refusal when another process took the session first.
- While a terminal takes a session over, it holds a generation-0 row in the index from before the close until it has claimed the session. A broker resume that arrives in that gap waits for the terminal's endpoint, as it waits on a held claim, instead of refusing the row or launching another host.
- A switch an embedding requests (`AgentSession.switchSession`), and `SessionManager.setSessionFile`, throw `SessionHeldError` for a held target before any event.
- `gjc --continue` in the TUI, and `autoResume` (in the TUI and with `-p`), start a new session instead and say why: `Your most recent session is open in another terminal (pid N), so a new session was started.` A held candidate that could not have been continued anyway is skipped, as before.
- The SDK session factories (`SessionManager.open`, `openExistingStrict`, `continueRecent`) and `createAgentSession` throw `SessionHeldError`, with `holder` naming the process (its surface and pid). A fork's source is never refused: `gjc --fork` reads a held source where it is.
- An owners directory that fails its safety checks refuses the session too (`SessionOwnershipError`), as the append lock does.
- Remote clients are unaffected: ACP `session/load` and `gjc sdk` attach to the holder's endpoint. If a launched host's open is refused anyway (another process claimed the session after the broker checked), the broker reports the same `live_session` outcome as the resume wait below.

A host claims the session before it publishes its index row and endpoint. When the holder claimed as a host and its row is not there yet, the warning waits for the row (at most 8 seconds, showing `Waiting for the session host…`) before it decides whether to offer Continue here. A holder that lets go during that wait is not warned about: the session opens as unheld.

### Claims at turn start

A session whose claim was not taken when it opened (another process held it, or the lock timed out or failed) is claimed again when a turn starts, so a terminal that opened a session its holder later let go of becomes the session's owner at a later prompt. The re-attempt backs off from the open: at most once every 5 seconds for a held session, and from 10 seconds doubling to 5 minutes after a timeout or failure. A re-attempt that finds the same outcome again is not counted again. Under `observe` the re-attempt runs beside the turn and the turn never waits for it. With `off`, nothing is re-attempted. Under `enforce`, the turn waits for it, and a held or failed claim is re-attempted at every turn:

- If another process now holds the session, the turn is not started and the holder keeps the session. The TUI shows the held-session warning with **Fork** and **Cancel**, and the unsent message goes back to the editor. `-p` and the SDK get `SessionHeldError`. A remote client of a session host (`gjc sdk`, ACP) gets `live_session`, the code the broker returns for a held session, with the operator message and `holder: { surface, pid }`; the turn's `turn.prompt_status` / `turn.result` record says `live_session` too. ACP keeps JSON-RPC `-32603` and carries `data.code: "live_session"` and `data.holder`.
- From then on, every other write to that session from this process is refused with `SessionHeldError` before it is written: a title, a rename, a compaction, an extension's entry or an SDK append. Nothing of the refused write is kept in memory. A refused write re-attempts the claim in the background (within the backoff), so writes resume on their own soon after the holder exits; a switch, fork or new session still works.
- A claim that fails (an owners-directory error) refuses the turn, as at open, and every other write, with `SessionOwnershipError`.
- A re-attempt that times out lets that turn run without a claim and shows a warning. The warning is a structured `notice` event (source `session-ownership`), never raw output on stdout: the TUI shows it as a notice, ACP sends it as an agent thought chunk, `-p --mode json` writes it as one `notice` event line, and text `-p` does not print it.

## Remote control attaches through the broker

Remote control never opens a second writer. An interactive TUI hosts an in-process SDK endpoint (unless it was started with `GJC_SDK_DISABLE=1`), so ACP `session/load` and `session/resume`, `gjc sdk session` and the chat daemons reach the session through the broker and the owner's endpoint: a remote prompt runs in the owner's process and lands in its transcript. A broker `session.resume` of a session that is live returns the owner's endpoint as `reused: true`. Lifecycle operations (`session.new`, `fork`, `resume`, `switch`, `branch`, `handoff`, `close`, `delete`) belong to the broker and are never offered on a session's own control surface.

A broker `session.resume` with no live endpoint to reuse first probes the claim, in `observe` and `enforce`. The probe takes nothing. If another process holds the session, for example a TUI that is still starting or has just switched to it, the broker waits for that process's endpoint and returns it as `reused: true`. The wait lasts at most 2 seconds under `observe` and 8 seconds under `enforce`, never longer than the request's readiness timeout, and it counts from when the broker received the request, so resumes queued on the same session do not add their waits up. If no endpoint appears:
- under `observe`, resume goes on as before ownership. Beside an embedding such as the desktop app, it launches a host, and that host counts the conflict. A TUI started with `GJC_SDK_DISABLE=1` gets the old `endpoint_stale` answer, and no host is launched.
- under `enforce`, resume fails with `live_session`, a message naming the holder, and `holder: { surface, pid }`, and launches nothing.

A chat daemon's resume (Telegram `/session_resume` and the like) under `enforce`, of a session whose holder has no endpoint (a TUI started with `GJC_SDK_DISABLE=1`, a `gjc -p` run, an embedding), waits up to those 8 seconds. It then replies `⏳` followed by the broker's message naming the holder.

If the holder lets go while the broker waits, resume goes on as before ownership: it launches a host if no live row remains, and a live generation-0 row that remains gets the old answer. Under `enforce` a live generation-0 row of another process is itself waited on as a holder, even with the claim free: that is a terminal taking the session over with Continue here ([above](#a-second-writer)).

The broker reads the mode at the probe and at every poll of the wait, taking its own mode lowered by an explicit lower value in `config.yml`. So `off` set during a wait ends the wait, and `observe` set during a wait stops its refusal. The broker's own mode is cached at its first ownership read, so a raise reaches it only after a restart. A host it launches reads `config.yml` when it starts, though, so after a raise to `enforce`, a holder with no index row is still refused, through that host's claim.

## Managed-store protections

Claims decide who may write. The managed store (gjc's own session storage under the agent directory) also checks every write it makes, whatever the mode, so a writer that claims nothing cannot silently overwrite another's turns. Sessions opened by path (`--resume <file>`) or kept in a `--session-dir` are outside the managed store and have none of these checks.

- **Compare-and-append.** Each append names the transcript identity this process expects (device, inode, link count, size and SHA-256 digest), and the store compares it with the file before it writes. A mismatch refuses the append before any byte is written (`ManagedAppendIdentityMismatchError`). Timestamp drift on the same file is allowed. A whole-file replacement is checked against the same identity and refused on a mismatch.
- **Expected-identity fence.** The session manager keeps the identity its own last write produced and passes it to every later write. Any change it did not make, by another gjc process, an older gjc, or an editor, moves the identity and stops the manager at its next write. The stop latches: every later write from that manager is refused the same way, even if the file is changed back, until the session is reopened. An externally truncated transcript is refused and not rewritten. A deleted transcript is not a mismatch: the next write recreates it from the manager's in-memory entries.
- **Transcript lock (Linux).** On Linux the native store appends in place and holds an exclusive `flock` on the transcript for each append and rewrite, so a rewrite never displaces an append that lands between its identity check and its swap, even between processes that claim nothing. The identity is checked again under the lock, before any byte is written. A write waits at most 2 seconds for the lock and then fails with `transcript_busy`. That is a refusal before writing, not an identity mismatch: it does not latch and does not stop the writer, and the write can be retried. A filesystem without a usable `flock` (`ENOLCK`, `EOPNOTSUPP`, `ENOSYS`, `EBADF`) writes without it, and on NFS the lock is not dependable.
- **Off Linux (macOS, Windows).** The native in-place append and replacement exist only on Linux; elsewhere they report `unsupported_platform`, and the store takes another path without the in-place transcript lock:
  1. It checks the transcript's identity in TypeScript.
  2. It copies the whole transcript into a staged file beside it, checking the identity and digest before and after the copy, and adds the new bytes there.
  3. It swaps the staged file in with the native exact replacement, which checks the destination's identity and digest once more just before the swap. On macOS it holds an exclusive `flock` on the destination for that check and swap, and verifies both names after the swap.

  On macOS every gjc writer of the transcript goes through that locked check, so two gjc writers cannot both win: the second one's recheck under the lock finds the first one's file and is refused before it writes. On Windows the swap holds the destination open with read and delete sharing but takes no exclusive lock, so two concurrent swaps are not ruled out there, and claims fail open there too.
- **Residual windows.** These checks narrow a race; they do not close it for a writer that takes no lock:
  - **NFS:** the Linux lock is not dependable, as above.
  - **Windows:** two gjc writers that both pass the checks before either swaps are not ruled out, and no claim keeps the second one out.
  - **Off Linux:** a writer that does not use the swap (an editor, or a tool appending in place) can change the transcript between the last check and the swap. On macOS the store finds that after the swap and reports the write as uncertain (below). The displaced file, with the other writer's bytes, is left as a detached file beside the transcript, not in it.

  Under `enforce` it is the single-owner claim, not these checks, that keeps a second gjc writer out.
- **Open transaction.** When `createAgentSession` is given a session manager whose open still owes the transcript a rewrite (a migration from an older format), it publishes that rewrite under the session's transaction lease in `.gjc-managed-session-internal/locks` beside the transcript. Under the lease it rereads the file and rewrites it only if it is still the one the open loaded. Otherwise the session is refused (`stale transcript identity`), and the caller reopens it instead of overwriting entries it never read. Read-only opens and listings never migrate.

## The operator stop

When the fence refuses a write, the process stops saving to that session and says so:

> Another process changed this session's transcript, so this process stopped saving to it. To continue, reopen the session with /resume (or gjc --resume), or fork it with gjc --fork.

The stop is for a refusal before writing: nothing from the refused write reached the transcript. This process keeps its own view and cursor, but its later writes to that session are refused until it reopens the session: `/resume` reads the transcript as it now is, and `gjc --fork` continues the conversation in a copy. `gjc -p` prints the message on stderr and exits 1. When the stop happens during startup, before anything ran in the resumed session (while startup model profiles are applied), the message is instead `Session was resumed by another process; this resume did not run. Retry, or resume a different session.`

Two other outcomes are not the stop:

- **Uncertain writes.** A change found after the bytes were written is not a refusal, and the write may have landed. On Linux that is `identity_changed_after_write`; on macOS it is a mismatch found by the check after the swap. It is reported as `ManagedCommittedMutationError` (`managed_append_committed_outcome_uncertain` or `managed_replace_committed_outcome_uncertain`).
- **A busy transcript.** `transcript_busy` is retryable and does not latch.

Under the default `enforce` a second gjc writer is refused before it opens, so the stop means a writer that ownership could not see:

- a process running with `observe` or `off` (for example through `GJC_SESSION_OWNERSHIP`);
- a claim that failed open: Windows, a filesystem without usable locks, or a lock timeout;
- a gjc version from before ownership claims;
- an edit to the transcript outside gjc.

## Operator notes

- **What the default `enforce` changes for users:**
  - A second terminal that resumes a session another terminal has open (`gjc --resume <id>`, the `--resume` picker, `/resume`) shows the held-session warning naming the holder, with **Fork into a new session** and **Cancel**.
  - Picking up on a PC a session started from a phone or a bot (Gajae Mobile, Telegram, `gjc acp`, `gjc sdk`) while the host the broker launched for it is still running shows the same warning with **Continue here**, which moves the session to this terminal between turns. Once that host has exited, the session opens with no warning.
  - That host does not exit as soon as Telegram, the ACP editor or the phone goes away. A host that has served a client exits after 30 minutes with no client attached. Observer-only connections, such as an idle chat daemon, do not count as attached. A host that no client ever attached to exits after 60 minutes. The host checks every 30 seconds. Until it exits, opening the session in a terminal shows the warning with Continue here.
  - `gjc -p --resume <id>` of a held session exits 1 and names the holder on stderr, before any model call. So does `gjc -p --continue` when the most recent session is held (a script run while a TUI has it open); in a terminal, `gjc --continue` and `autoResume` start a new session instead and say why.
  - Starring, unstarring or deleting a held session in the picker is refused with a message naming the holder, and a broker `session.delete` of a held session answers `live_session`.
  - Remote clients (ACP `session/load`, `gjc sdk session send`, the notification daemons) still attach to the process that holds the session; their prompts run there.
- **Opting out:** `gjc config set session.ownership.mode observe` (claims and counts, never refuses) or `off` (no claims at all) in the global config; restart running gjc processes afterwards (below). Hosts the broker launches follow that file too.
- **Kill switch:** `gjc config set session.ownership.mode off` writes the global config (`config.yml` in the agent directory). The setting is global-only: a project `.gjc/settings.json` or `config.yml` cannot change it, and SDK `config.patch` refuses it.
- **Environment override:** `GJC_SESSION_OWNERSHIP=off` (or `observe`) can only lower the configured mode, never raise it. A value that comes from a project `.env` is ignored. A value set in your shell applies only to processes started from that shell. Hosts launched by the SDK broker (ACP sessions, `gjc sdk`, Telegram and other daemon sessions) take the broker's environment, not the shell of the client that asked for them, so use `config.yml` to change their mode.
- **When a change applies:** restart running gjc processes after changing the mode; processes started afterwards use the new mode. A running TUI keeps claiming under the mode it started with, for `/new`, `/resume` and `/fork` too, even on Linux, where it hot-reloads other `config.yml` settings. An SDK embedding without process settings reads `config.yml` once. Refusals are the exception: each refusal reads `config.yml` again and is dropped when that file now names `off` or `observe`, so setting either stops the next refusal in a running process at once. A file that names no mode, or cannot be read (gjc logs a warning), leaves the refusal as it was.
- **Where to look:** `gjc session owners` (or `--json`) lists the sessions held right now and their holder's surface and pid. `gjc stats --summary` and `gjc stats --json` show the ownership counters (`claim_taken`, `claim_released`, `claim_conflict`, `held_at_exit`, `held_at_signal_exit`, `fail_open` and its reasons, and others), per gjc version. `held_at_exit` counts the claims a process still held when it exited on its own, a missed release; claims that SIGINT, SIGTERM or SIGHUP ended count as `held_at_signal_exit`. A write to a session another process held when this process claimed it counts `write_while_held`: expected under `observe`, refused under `enforce`. A write that no claim, and no failed or fail-open claim, explains counts `write_without_claim`, which is a gjc bug worth reporting. A process adds its counts when it exits, on a signal too; one killed with SIGKILL adds nothing, so the totals are a lower bound and a long-running process reports when it stops.

## History

This page replaces the former "shared session branches" page. That page planned to let several processes write one managed session, each on its own branch, by publishing every write through a short cross-process transaction ("shared publication"). Single-owner claims replaced that plan: with one writer per session there are no concurrent branches to merge, so the shared-publication layer was removed and every session writes through the one path described here. The managed-store protections above stay.
