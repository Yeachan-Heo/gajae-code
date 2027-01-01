# bash

> Execute a shell command in the session workspace, with optional PTY or background-job handling.

## Source
- Entry: `packages/coding-agent/src/tools/bash.ts`
- Model-facing prompt: `packages/coding-agent/src/prompts/tools/bash.md`
- Key collaborators:
  - `packages/coding-agent/src/tools/bash-interactive.ts` — PTY/TUI execution path.
  - `packages/coding-agent/src/tools/bash-interceptor.ts` — blocks tool-better shell patterns.
  - `packages/coding-agent/src/tools/bash-skill-urls.ts` — expands internal URLs to paths.
  - `packages/coding-agent/src/exec/bash-executor.ts` — non-PTY shell execution.
  - `packages/coding-agent/src/session/streaming-output.ts` — tail buffer, truncation, artifact spill.
  - `packages/coding-agent/src/tools/tool-timeouts.ts` — timeout clamp bounds.
  - `packages/coding-agent/src/config/settings-schema.ts` — default interceptor rules.
  - `docs/bash-tool-runtime.md` — deeper executor/runtime notes; use as the companion doc for shell-session internals.

## Inputs

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `command` | `string` | Yes | Shell command text to execute. A leading `cd <path> && ...` is rewritten into `cwd` only when `cwd` was omitted. |
| `env` | `Record<string, string>` | No | Extra environment variables. Keys must match `^[A-Za-z_][A-Za-z0-9_]*$` or the tool throws. Values also go through internal-URL expansion. |
| `timeout` | `number` | No | Timeout in seconds. Default `300`; clamped to `1..3600` by `clampTimeout("bash", ...)`. |
| `cwd` | `string` | No | Working directory, resolved against `session.cwd` via `resolveToCwd`. Must exist and be a directory. |
| `pty` | `boolean` | No | Request PTY mode. Default `false`. PTY is used only when `pty: true`, `GJC_NO_PTY !== "1"`, and the tool context has a UI. |
| `output` | `{ match?: string; lines?: number; kib?: number }` | No | Selects the inline output for this call: lines matching a regex, then the last N lines, then a tail budget in KiB (1 to 10; 10 when only `match` or `lines` is set). Without it the `tools.bashOutput*Bytes` settings apply. |
| `activity` | `{ kind: "browser"; provider: "aside"; mode: "repl" \| "exec" }` | No | Declares browser activity for the aside browser backend. Carried into result details as `details.activity`. |
| `searchTerms` | `string` | No | Present in the schema only when `spotlight.enabled` is true. Optional words expected in relevant output lines, in the output's language (for example `login, auth, JWT, expired, 401`). Used only for Spotlight ranking; never changes what the command executes. |
| `async` | `boolean` | No | Background execution request. Present only when `async.enabled` is true for the session. Returns immediately with a job id instead of waiting. |
| `await` | `boolean` | No | Requires `async:true`. Default false. Opts this newly created job into the session/owner wait barrier; end the launching turn instead of polling. |

Awaited jobs keep their existing execution deadlines. All enrolled jobs must settle
(success, failure, timeout or cancellation) before one result-driven wake delivers
their outcomes. Goal/todo reminders, interactive goal timers and recovery
continuations stay parked without spending reminder budgets. Explicit user input
still runs; the hold reapplies afterward. Omitted/false preserves existing behavior.
ACP v1 holds the originating `session/prompt` open at the dependency checkpoint,
delivers all results and continues inside the same turn before responding. Prompt
inactivity and active-runtime deadlines do not run while that explicit wait is held.
`session/cancel` releases the wait and settles the prompt as `cancelled`; default
`turn` scope leaves the jobs running. A new prompt settles the held prompt first,
without a conflict. Late results remain queued for a subsequent prompt, exactly
once, rather than starting an unrepresentable ACP v1 turn after cancellation.
Print and JSON hosts also remain alive through result delivery and continuation.
Only hosts with no result-continuation owner reject `await:true`. Existing jobs
cannot be enrolled retroactively. This is an in-memory, session-lifetime contract,
not cross-process exactly-once recovery. A wait started by a non-ACP attachment in
a shared session retains its existing behavior pending a separate presentation
decision; the hold policy applies to the originating ACP prompt, not every attachment.

Result admission gets at most one immediate retry, not a timer/poll loop. A second
refusal retains the outcomes in session context (and the transcript when writable),
reports the job IDs and refusal reason, and releases the barrier. A later user turn
sees the retained outcomes once. Artifact-formatting failures deliver bounded
original outcomes with a diagnostic instead of repeatedly retrying. Existing owned
abort and session-replacement fences still prevent predecessor results from waking
a stopped or replacement owner.

## Outputs
The tool returns a single `text` content block plus optional `details`.

- Success, foreground:
  - `content[0].text`: command output, or `(no output)` when the command produced nothing.
  - `details.timeoutSeconds`: effective timeout after clamping.
  - `details.requestedTimeoutSeconds`: only present when the requested timeout was clamped.
  - `details.meta.truncation`: present when output was truncated in memory; includes `artifactId` when stored output was published. A capped artifact reports omitted UTF-8 bytes rather than claiming completeness.
- Success, background start (`async: true` or auto-background):
  - `content[0].text`: optional preview tail, timeout notice if any, then `Background job <id> started: <label>` with follow-up instructions.
  - `details.async`: `{ state: "running", jobId, type: "bash" }`.
- Background progress / completion:
  - delivered through `onUpdate` / async job manager, not the initial return.
  - running updates contain tail text and `details.async.state: "running"` only after the job is considered backgrounded.
  - completion/failure updates carry final text and `details.async.state: "completed" | "failed"`.
- Failure:
  - the tool throws `ToolError` / `ToolAbortError`; non-zero exits are surfaced as errors, not success results.

Stdout and stderr are merged before the model sees them. Non-zero exit codes are appended to the thrown error text as `Command exited with code <n>`.

## Flow
Before asynchronous preparation, Bash and Monitor capture the originating session's private artifact publisher. That same callback follows foreground, background, managed, client-terminal, and PTY output; a committed session transition or closed owner cannot redirect retained output into its successor.
Direct SDK `AgentSession.executeBash()` also captures its minimized-original publisher before awaited `user_bash` hooks. Its original-output helper consumes that retained callback directly rather than looking up the current manager or artifact path after execution.

1. `BashTool.execute()` in `packages/coding-agent/src/tools/bash.ts` reads `command`, normalizes `env`, and defaults `timeout` to `300`.
2. If `cwd` is absent, it rewrites a leading `cd <path> && ...` into the structured `cwd` field and strips that prefix from `command`.
3. If `async: true` is requested while `async.enabled` is off, it throws `ToolError` before any execution.
4. If `bashInterceptor.enabled` is on, `checkBashInterception()` runs against both the original command and the `cd`-stripped command. A matching enabled rule throws before URL expansion or execution.
5. `expandInternalUrls()` rewrites supported internal URLs inside `command`, each `env` value, and protocol-looking `cwd` values. Command/env replacements are shell-escaped unless `noEscape` is requested by the caller path.
6. `resolveToCwd()` resolves `cwd` against `session.cwd`; `fs.stat()` verifies that the target exists and is a directory.
7. `clampTimeout("bash", requestedTimeoutSec)` enforces `TOOL_TIMEOUTS.bash` (`default: 300`, `min: 1`, `max: 3600`). When clamped, `#buildCompletedResult()` / `#buildBackgroundStartResult()` append a notice line.
8. Execution path splits:
   1. `async: true` -> `#startManagedBashJob()` registers a session async job and returns immediately.
   2. Non-PTY with `bash.autoBackground.enabled` and an async job manager -> starts a managed job, waits up to `min(thresholdMs, timeoutMs - 1000)`, and either returns the completed result or converts the run into a background job.
   3. Foreground non-PTY, ACP client-terminal, and PTY waits are manager-backed when async support is available, so the fold chord can transfer ownership without restarting the command; otherwise they remain ordinary foreground waits.
9. Foreground non-PTY calls `executeBash()` from `packages/coding-agent/src/exec/bash-executor.ts`.
10. Foreground PTY calls `runInteractiveBashPty()` from `packages/coding-agent/src/tools/bash-interactive.ts`.
11. Output sinks publish through the invocation-retained callback and the originating `SessionManager`'s authorized secure writer. They do not fall back to an allocator or a raw artifact pathname.
12. `executeBash()` loads shell settings, optional shell snapshot, and shell minimizer settings, then runs via a persistent native `Shell` session or one-shot `executeShell()`. `docs/bash-tool-runtime.md` covers that path in detail.
13. `runInteractiveBashPty()` creates a `PtySession`, overlays an xterm-backed console UI, forwards user key input into the PTY, captures output through `OutputSink`, and keeps the PTY owned by the manager when its observer folds. Escape explicitly kills; disposal alone never kills folded work.
14. On completion, `#buildCompletedResult()` formats `(no output)` when needed, attaches truncation metadata from the `OutputSink` summary, and re-checks exit status / timeout / cancellation before returning.
15. On non-zero exit, timeout, missing exit status, or cancellation, `#buildResultText()` throws with the captured output included in the error message.

## Modes / Variants
1. Foreground non-PTY
   - Default path.
   - Uses `executeBash()`.
   - Streams tail-only updates through a `createMaskedStreamBatcher()` feeding a `TailBuffer` (admission-masked preview text, throttled by `executeBash()`'s 50 ms `onChunk` window; direct streaming callbacks are masked by the same batcher).
2. Foreground PTY
   - Requires `pty: true`, UI context, and `GJC_NO_PTY !== "1"`.
   - Uses `runInteractiveBashPty()` and a `PtySession` overlay; observer disposal is non-owning, while Escape or `job cancel` kills the session.
   - Supports interactive input; `Esc` kills the session from the overlay.
3. Explicit background job
   - Requires `async: true` and `async.enabled`.
   - Registers a job with `session.asyncJobManager` and returns `{ state: "running", jobId }` immediately.
4. Auto-backgrounded non-PTY job
   - Requires `bash.autoBackground.enabled`, no PTY, and an async job manager.
   - Starts like a foreground managed job, then backgrounds it when it outlives the wait window.
5. Intercepted command
   - No subprocess created.

6. Foreground fold
   - The remappable `app.tool.backgroundFold` chord (Alt+Shift+B by default; Cmd+B on macOS) can fold a running managed non-PTY Bash wait, ACP client-terminal wait, or PTY wait into a manager-owned job.
   - A user steer admitted into the live run folds the same three surfaces automatically once the command has run for `STEER_FOLD_GRACE_MS` (2000 ms, exported from `bash.ts`, not configurable). Steers inside the grace window let the command finish normally. The steer fold fires only while `busyPromptMode` is `steer`; `toolInterruptPolicy` is not a gate, since a fold never kills the command; the `bash.autoBackground` setting is not consulted.
   - Every fold records `metadata.foldReason` on the job (`steer` | `chord` | `timer` | `sdk_control`) through `AsyncJobManager.markBackgrounded(jobId, generation, reason)`. `async: true` jobs are backgrounded without a fold reason (`markStartedInBackground`).
   - The background-start result carries `details.foldReason`; a steer fold appends `Folded into background job <id> because a user steer arrived; the command keeps running with its original timeout and its result will wake a later turn.`
   - Chord, timer, and SDK-control folds stop the foreground turn cleanly after the result boundary; completion wakes a later turn with a receipt containing output, original intent, and a `job` retrieval handle. A steer fold does NOT end the turn: the same run consumes the steer at the tool boundary right after the fold result (subagent-await parity), remaining parallel tools in that batch are skipped, and the job's completion wakes a later turn.
   - Folded jobs retain their original deadline and live `job tail` output. PTY observer disposal is non-owning; `job cancel` kills the live PTY through the manager lifecycle. Esc still aborts and kills the foreground command; a steer never kills it.
   - Large ordinary and parked completion results use secured session artifact storage. A storage refusal still delivers the bounded completion preview with an explicit unavailable notice, not a fabricated artifact link or a dropped completion. Saved notices identify completion output rather than full command stdout; capped artifacts report omitted UTF-8 bytes. Existing cancelled/suppressed delivery rules are unchanged.

## Side Effects
- Filesystem
  - Validates `cwd` with `fs.stat()`.
  - May allocate and write artifact files for full output (`bash`) and minimizer-preserved raw output (`bash-original`).
  - `expandInternalUrls(..., { ensureLocalParentDirs: true })` creates parent directories for `local://` paths before execution.
- Subprocesses / native bindings
  - Non-PTY uses native shell execution via `@gajae-code/natives` (`Shell.run()` or `executeShell()`).
  - PTY uses native `PtySession.start()`.
- Session state
  - Reads session settings for async, auto-background, interceptor, tool availability, and shell configuration.
  - Registers jobs with `session.asyncJobManager` for explicit/auto background runs.
  - Uses `session.getSessionId()` to isolate shell reuse and async session keys.
  - Uses `session.captureArtifactPublication()` to retain artifact publication authority before asynchronous preparation.
- User-visible prompts / interactive UI
  - PTY mode opens a TUI overlay titled `Console` and forwards input to the PTY.
  - Background start messages direct the agent to the `job` tool (use `list: true` for a snapshot, or pass `poll: [id]` to wait).
- Background work / cancellation
  - Async and auto-background jobs continue after the initial tool return.
  - Cancellation aborts the native run; Escape and `job cancel` kill a PTY, while overlay disposal alone is non-owning for folded work.
  - Processes a non-PTY command leaves running when its shell closes, on POSIX hosts where `createShell()` runs it in an `IsolatedShell` (`packages/coding-agent/src/exec/bash-shell-guardian.ts`). PTY mode (`PtySession`) and Windows do not have this release step.
    - After a command completes normally, `IsolatedShell` sends a `release` record. The guardian pins every live process the shell owns at that moment (pid and incarnation) and forwards the same set to the supervisor (`packages/coding-agent/src/exec/bash-shell-release.ts`).
    - When the shell closes, guardian cleanup and the supervisor's Linux subreaper reap spare every process in a session, other than the shell's, that a pinned process is still alive in. For example, `git gc --auto` with `gc.autoDetach` keeps running. Whether a process is spared is read from its session at that moment, so a child that called `setsid()` after its command completed is spared too. When anything is spared, the other processes are signalled one at a time instead of with a tree kill, so killing a parent never reaches a spared child.
    - A process still in the shell's session when it closes is killed, including background jobs (`cmd &`, `nohup cmd &`) and a child that would only call `setsid()` later.
    - A session id is trusted only while a pinned process is alive in it. If every pinned member of a session has exited, its remaining members are killed: the id could have been reused by a later run.
    - On a persistent shell the release covers every process the shell owns at that moment, not just the command that completed: a background job from an earlier command that detaches later is released at the next normal completion.
    - A cancelled, timed-out, or signal-killed command releases nothing, so everything it started is killed, including detached sessions. On macOS the published shared SDK broker is the one exception.
    - A process that a released process starts after the release and that moves into yet another new session is not released.

## Limits & Caps
- Default timeout: `300s` (`TOOL_TIMEOUTS.bash.default` in `packages/coding-agent/src/tools/tool-timeouts.ts`).
- Timeout clamp: `1..3600s` (`TOOL_TIMEOUTS.bash.min/max`).
- Auto-background default threshold: `60_000ms` (`DEFAULT_AUTO_BACKGROUND_THRESHOLD_MS` in `packages/coding-agent/src/tools/bash.ts`), further capped to `timeoutMs - 1000` by `#resolveAutoBackgroundWaitMs()`.
- The local non-PTY execution timeout does not include scheduler queueing, shell startup, cleanup or final artifact publication. The `[Timeout: …]` footer displays the configured value, not an error.
- In-memory output tail cap: `50 * 1024` bytes (`DEFAULT_MAX_BYTES` in `packages/coding-agent/src/session/streaming-output.ts`). Once exceeded, the sink keeps only the tail window in memory.
- Streaming callback throttle in `executeBash()`: `50ms` between `onChunk` calls when streaming is enabled.
- TUI collapsed preview: `10` visual lines (`BASH_DEFAULT_PREVIEW_LINES`) when rendered inline in the agent UI; this is a renderer cap, not a tool output cap.

## Errors
- Input validation:
  - invalid env key -> `ToolError("Invalid bash env name: <key>")`.
  - async requested while disabled -> `ToolError("Async bash execution is disabled...")`.
  - missing async job manager -> `ToolError("Async job manager unavailable for this session.")`.
  - missing/bad `cwd` -> `ToolError("Working directory does not exist: ...")` or `ToolError("Working directory is not a directory: ...")`.
- Interceptor:
  - matched command -> `ToolError` with `Blocked: <rule.message>` and the original command.
  - invalid interceptor regexes are silently skipped by `compileRules()`.
- Internal URL expansion:
  - unsupported scheme, unknown skill, path traversal, missing router support, or router resolution failures all throw `ToolError` from `packages/coding-agent/src/tools/bash-skill-urls.ts`.
- Execution:
  - non-zero exit -> thrown `ToolError` containing captured output plus `Command exited with code <n>`.
  - missing exit code -> thrown `ToolError` with `Command failed: missing exit status`.
  - timeout -> thrown `ToolError`; PTY uses `Command timed out after <n> seconds`, non-PTY executor returns cancelled output that `BashTool` converts to an error.
  - user abort -> `ToolAbortError` when the caller signal is aborted.
- Missing artifact publication authority reports storage unavailable; publication refusal reports a bounded failure diagnostic. Execution output remains available, but neither outcome produces a successful artifact reference or falls back to a raw file write.

## Notes
- `strict = true` and `concurrency = "exclusive"` are set on `BashTool`; within a single batch it waits for earlier calls and blocks later calls until it returns. Independent subagents and jobs that have already returned a background start result can overlap.
- The tmux self-pane injection guard runs as a `BashTool` preflight; direct `AgentSession.executeBash()` and SDK Bash execution bypass it. It is best-effort static analysis, not a security boundary: it recognizes supported direct calls, wrappers, and shell payloads, but cannot reliably detect arbitrary interpreter one-liners or shell variable indirection, and it does not mediate commands launched by the Python/eval tools.
- `command` and `env` URL expansions shell-escape replacements; `cwd` expansion uses `noEscape: true` because it becomes a filesystem path argument, not shell text.
- `checkBashInterception()` blocks only when the matching rule's `tool` name is present in `ctx.toolNames`; missing tools disable their corresponding rule.
- Default interceptor rules come from `DEFAULT_BASH_INTERCEPTOR_RULES` in `packages/coding-agent/src/config/settings-schema.ts`:
  - `cat|head|tail|less|more` -> `read`
  - `grep|rg|ripgrep|ag|ack` -> `search`
  - `find|fd|locate` with name/type/glob flags -> `find`
  - `sed -i`, `perl -i`, `awk -i inplace` -> `edit`
  - `echo|printf|cat <<` with an output redirection of its own -> `write`. The redirection is only attributed to that leading command, so a redirection after `;`, `&&`, `||`, or `|` does not match, and fd redirections such as `2>/dev/null` are not treated as file writes.
- PTY mode is ignored in non-UI contexts and when `GJC_NO_PTY=1`; the tool silently falls back to non-PTY execution.
- Non-PTY runs merge `NON_INTERACTIVE_ENV` with `env`; PTY runs also prepend `NON_INTERACTIVE_ENV` before custom env values.
- When the shell minimizer rewrites output inside `executeBash()`, the visible output is replaced with minimized text and a `[raw output: artifact://<id>]` footer may be appended if `onMinimizedSave` persisted the original text.
- An `output` option selects from the sanitized command output, so the shell minimizer and Spotlight shaping are skipped for that call. Omitted output is published as an artifact when storage is available, provided GJC captured the complete source; already-truncated ACP client output is a partial capture that cannot be recovered as a complete artifact. On an ACP client terminal an output view requests a finite 10 MiB retention cap instead of an unbounded stream and reports client-side source truncation in the view and artifact semantics. `match` tests whole lines before the column cap shortens them for display, searches at most the last 10 MiB, and says so when output was longer. If the filter itself fails, the unfiltered tail is returned with a notice. A smaller `tools.maxInlineResultBytes` still caps the result. A failing command keeps the requested budget in its error text. Direct master spawn rejects the option. Live progress previews are not filtered, except client-terminal poll updates.
- When Spotlight shaping is enabled (`spotlight.enabled`, on by default; set it to `false` to disable; with no `spotlight.url` the built-in local BM25 scorer is used, and a configured URL uses the HTTP scorer), a completed non-minimized large output may be replaced once by rank-selected lines within the smaller of a 3,000-byte window and today's visible bytes (including the truncation notice), never larger in bytes or estimated tokens than today's result. With the default 1 KB Bash tail this gains relevance rather than reducing size; already-truncated Bash requires only "not larger" while fully visible results require 100 estimated tokens saved. Head/tail and exit/status lines, bounded error lines, one-line context when it fits, and `artifact://` gap markers are retained. Marker line numbers use the artifact's line structure; the persisted full artifact remains available. Minimized output is left to the minimizer. Any scorer/redirect/timeout/artifact/savings failure leaves the normal output unchanged. See `docs/spotlight.md`.
- The TUI renderer parses partial JSON to recover `env` assignments early in streaming previews; that behavior is display-only.
- For executor internals that are not tool-specific — shell session reuse keys, snapshots, prefix handling, and native timeout behavior — see `docs/bash-tool-runtime.md`.
