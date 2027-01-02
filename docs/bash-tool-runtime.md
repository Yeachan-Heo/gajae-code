# Bash tool runtime

This document describes the **`bash` tool** runtime path used by agent tool calls, from command normalization to execution, truncation/artifacts, and rendering.

It also calls out where behavior diverges in interactive TUI, print mode, ACP, and user-initiated bang (`!`) shell execution.

## Scope and runtime surfaces

There are two different bash execution surfaces in coding-agent:

1. **Tool-call surface** (`toolName: "bash"`): used when the model calls the bash tool.
   - Entry point: `BashTool.execute()`.
   - Parameters include `command`, optional `env`, `timeout`, `cwd`, `pty`, and, when `async.enabled` is true, `async`.
2. **User bang-command surface** (`!cmd` from interactive input): session-level helper path.
   - Entry point: `AgentSession.executeBash()`.

Both eventually use `executeBash()` in `src/exec/bash-executor.ts` for non-PTY execution, but only the tool-call path runs normalization/interception, optional managed background-job handling, and tool renderer logic.

## Scheduling and timeouts

Bash is exclusive within an agent's tool-call batch. The scheduler waits for earlier calls before dispatching Bash and holds later calls until the Bash tool returns. A pending card is not evidence that a command started. Independent subagents and already-backgrounded jobs can still run concurrently.

The `[Timeout: …]` footer shows the configured limit, not a timeout error. For local non-PTY commands the execution timer does not cover time queued behind another tool, shell startup or publication of the completed output.

## End-to-end tool-call pipeline

## 1) Input handling and parameter merge

`BashTool.execute()` currently handles input before execution as follows:

- validates optional `env` names against shell-variable syntax,
- extracts a leading `cd <path> && ...` into `cwd` when `cwd` was not supplied,
- rejects `async: true` when `async.enabled` is false,
- optionally removes harmless trailing `| head ...` / `| tail ...` limiters through `applyBashFixups()` when `bash.stripTrailingHeadTail` is enabled,
- leaves output-window selection to `OutputSink`: the `tools.bashOutputTailBytes` tail budget (1 KiB by default), plus head+tail middle elision when `tools.bashOutputHeadBytes` is non-zero (0 by default). The shared `tools.artifactTailBytes` / `tools.artifactHeadBytes` keys do not apply to Bash output: every final Bash result carries `details.meta.retention = "bash"`, and the post-processing wrapper (`wrapToolWithMetaNotice` threshold spill and the `tools.maxInlineResultBytes` inline backstop) reads that stamp rather than the wrapped tool's name, so a Bash result returned by `recipe` is budgeted the same way. Inside the shared size cap (`tools.maxInlineResultBytes`, 12 KB by default) the backstop caps head and tail independently by the Bash keys, so the cap only ever shrinks a Bash excerpt. Only the cap itself and `tools.artifactTailLines` remain shared. A call that sets `output` replaces these budgets for that result: the sink applies the requested view and stamps `details.meta.retentionBytes`, which the wrapper uses instead of the Bash keys.

## 2) Optional interception (blocked-command path)

If `bashInterceptor.enabled` is true, `BashTool` loads rules from settings and runs `checkBashInterception()` against the normalized command.

Interception behavior:

- command is blocked **only** when:
  - regex rule matches, and
  - the suggested tool is present in `ctx.toolNames`.
- invalid regex rules are silently skipped.
- on block, `BashTool` throws `ToolError` with message:
  - `Blocked: ...`
  - original command included.

Default rule patterns (defined in code) target common misuses:

- file readers (`cat`, `head`, `tail`, ...)
- search tools (`grep`, `rg`, ...)
- file finders (`find`, `fd`, ...)
- in-place editors (`sed -i`, `perl -i`, `awk -i inplace`)
- shell redirection writes (`echo ... > file`, heredoc redirection)

### Caveat

`InterceptionResult` includes `suggestedTool`, but `BashTool` currently surfaces only the message text (no structured suggested-tool field in `details`).

## 3) CWD validation and timeout clamping

`cwd` is resolved relative to session cwd (`resolveToCwd`), then validated via `stat`:

- missing path -> `ToolError("Working directory does not exist: ...")`
- non-directory -> `ToolError("Working directory is not a directory: ...")`

Timeout is clamped to `[1, 3600]` seconds and converted to milliseconds.

## 4) Artifact allocation

Bash captures the session's artifact publisher before preparation. When the completed output needs storage, the first writer scans top-level log and claim names for the next ID. Concurrent writers sharing that manager wait for the same scan. Ordinary Bash output allocation still requires an atomic no-replace claim. Bounded retries refresh the starting ID on the first conflict and again if contention persists. Allocation and individual managed reads do not require a full snapshot of unrelated outputs.

Publication failure leaves the bounded output and a diagnostic, not a reference to an unpublished artifact.

## 5) PTY vs non-PTY execution selection

`BashTool` chooses PTY execution only when all are true:

- tool input `pty === true`
- `GJC_NO_PTY !== "1"`
- tool context has UI (`ctx.hasUI === true` and `ctx.ui` set)

Otherwise it uses non-interactive `executeBash()`.

That means print mode and non-UI tool contexts always use non-PTY.

## Non-interactive execution engine (`executeBash`)

## Shell session reuse model

`executeBash()` caches native `Shell` instances in a process-global map keyed by:

- shell path,
- configured command prefix,
- snapshot path,
- serialized shell env,
- optional agent session key.

Session-level bang-command executions pass `sessionKey: this.sessionId`.

Tool-call executions pass `sessionKey: this.session.getSessionId?.()`, when available. In both surfaces, a session key isolates shell reuse per session; without one, reuse falls back to shell config/snapshot/env.

Bash and Monitor run deletion preflight in a separate worker before launching a command or registering a job. The check has its own deadline of five seconds or the clamped command timeout, whichever is shorter. The command still gets its full execution timeout after admission. Cancellation, worker failure, a missed deadline, or exceeding the analysis limits (4,096 command visits across scripts or 16,777,216 UTF-16 code units of cumulative text expansion including intermediate results) stops the request without running the command. Beyond 64 distinct working directories, preflight treats the directory as unknown: ordinary builds can continue, but relative recursive deletions and explicitly relative executables whose identity cannot be verified are refused. A child shell cannot use a stale `PWD` to authorize a deletion after a wrapper changes directories. Split complex scripts into smaller calls when the analysis limit is reached. A timeout bounds the caller's wait, not a native filesystem call already in progress. Workers retain their slot until close; new checks are refused while all 32 slots are occupied.

Ordinary foreground Bash tool calls remain eligible for reuse. Commands involving `rm`, `find`, `xargs`, nested shells, `eval`, `trap`, or dynamically expanded program names run one-shot so deletion preflight does not depend on state left by earlier calls. Supply needed variables in the call environment or set them in the same script.

Deletion preflight refuses recursive removal after link- or path-changing commands such as `mv`, `ln`, `git clone`/`git checkout` or archive extraction, after shell function definitions, after sourced shell code (`source` or `.`) in the command or configured prefix, and when a path that launches the configured shell (such as interactive PTY execution) uses an unsupported dialect such as Fish. Non-PTY execution uses Brush Bash mode and is checked with Bash grammar even when the configured shell path is a different dialect. Preflight treats assignments before special builtins as possibly persisting, ignores `)` inside comments and here-document bodies when matching command-substitution boundaries, and fails closed when nesting exceeds the checking depth limit. It also refuses shell actions under `find` and `xargs`, even for non-deleting scripts, because their arguments can change at execution time. Use a separate call with explicit paths for cleanup.

Preflight tracks `cd -P` through symlinked path components before treating `..` as a parent reference, updates `OLDPWD` on modeled directory changes, and marks path assumptions stale after other `xargs`-dispatched utilities before a later recursive deletion. Unresolved command substitutions remain fail-closed, so a temporary path assigned from a command such as `tmp=$(mktemp -d); rm -rf "$tmp"` is refused unless its destination is known statically.

On Windows, POSIX-rooted operands are mapped through the POSIX root of the executable resolved from the effective `PATH`; when the configured shell's Git Bash, Cygwin or MSYS install root is known, the executable must share its mount mapping, and when that root cannot be derived the executable's own install root and mount mapping are derived and validated instead. POSIX-rooted recursive deletions are refused when that runtime mapping cannot be established. Preflight models Brush's Windows PATH setup (MSYS translation and discovered Git executable directories) before applying command-level `PATH` overrides. `/mnt` is treated as a drive prefix only when the shell's mount configuration defines it. Preflight treats `HOME` inside a `sudo` child as unknown because policy can reset it. It refuses `find` arguments whose expansion is unknown, combines modeled `xargs` input with `find`'s fixed arguments before deciding whether deletion was requested, and limits brace expansion to 64 results per word. Directory identity checks also protect aliases such as bind mounts without following a final symlink.

Preflight replays `shopt` pathname-expansion options such as `nocaseglob` and `globstar`, invalidates default `read`/`mapfile`/`readarray` destinations when no explicit name is supplied, and checks BSD `xargs -J` replacement arguments against each input line. Recursive deletion is refused in PTY login shells, whose startup files can redefine commands after preflight, and in ACP client terminals whose home directory and platform cannot be verified. GNU `timeout` long and attached option arguments are parsed before locating its duration and command, and unsupported or ambiguous forms fail closed. GNU `env` options, including `-a`/`--argv0` arguments and clustered short options, are parsed before locating its command, and unsupported or ambiguous env forms fail closed. `trap` options are parsed before selecting the handler, unsupported or ambiguous trap forms fail closed, and registered deferred trap handlers are rechecked against every reachable later shell state and any variables the handler can change. A command word with an unquoted glob fails closed instead of being classified from its unexpanded text. Windows environment keys are canonicalized for `PATH` with the same override precedence as native execution before resolving a POSIX runtime. `find` link-changing actions invalidate later deletion checks, and Linux recursive `find` deletion verifies that nested mount points under its traversal roots do not alias protected directories, failing closed when the mount topology cannot be checked. Nested Bash environments that enable `xtrace` have `PS4` command substitutions checked or refused, and nested zsh recursive deletion is refused unless startup files are disabled through `-f`, `--no-rcs`, or `NO_RCS`.

## Shell config and snapshot behavior

At each call, executor loads settings shell config (`shell`, `env`, optional `prefix`).

BashTool call execution paths pass `disableShellSnapshot: true`, so they skip `getOrCreateSnapshot()` and do not load a snapshot capturing user aliases, functions, and options from rc.

Other `executeBash()` callers that leave snapshots enabled (such as user-initiated bang (`!`) shell commands) still attempt `getOrCreateSnapshot()` when the selected shell includes `bash`:

- snapshot captures aliases/functions/options from user rc,
- snapshot creation is best-effort,
- failure falls back to no snapshot.

If `prefix` is configured, command becomes:

```text
<prefix> <command>
```

## Streaming and cancellation

`Shell.run()` streams chunks to `OutputSink` and optional `onChunk` callback.

Cancellation:

- aborted signal triggers `shellSession.abort(...)`,
- timeout from native result is mapped to `cancelled: true` + annotation text,
- explicit cancellation similarly returns `cancelled: true` + annotation.

No exception is thrown inside executor for timeout/cancel; it returns structured `BashResult` and lets caller map error semantics.

## Interactive PTY path (`runInteractiveBashPty`)

When PTY is enabled, tool runs `runInteractiveBashPty()` which opens an overlay console component and drives a native `PtySession`.

Behavior highlights:

- xterm-headless virtual terminal renders viewport in overlay,
- keyboard input is normalized (including Kitty sequences and application cursor mode handling),
- `esc` while running kills the PTY session,
- terminal resize propagates to PTY (`session.resize(cols, rows)`).

Environment hardening defaults are injected for unattended runs:

- pagers disabled (`PAGER=cat`, `GIT_PAGER=cat`, etc.),
- editor prompts disabled (`GIT_EDITOR=true`, `EDITOR=true`, ...),
- terminal/auth prompts reduced (`GIT_TERMINAL_PROMPT=0`, `SSH_ASKPASS=/usr/bin/false`, `GH_PROMPT_DISABLED=1`); `CI` is deliberately not set, because tools and test suites read it as "running in CI",
- package-manager/tool automation flags for non-interactive behavior.

PTY output is normalized (`CRLF`/`CR` to `LF`, `sanitizeText`) and written into `OutputSink`, including artifact spill support.

The overlay observes the process. Closing the view does not signal process exit, and neither xterm rendering nor the host's return from `ui.custom` gates delivery. Folding resolves the foreground with a job receipt; the runner still waits for the actual PTY result and sink summary. The last frame may not finish drawing before the view closes.

On PTY startup/runtime error, sink receives `PTY error: ...` line and command finalizes with undefined exit code.

## Output handling: streaming, truncation, artifact spill

Both PTY and non-PTY paths use `OutputSink`.

The shared tool-result spill, inline-size backstop and large async completion formatter use the same artifact wait budget as terminal publication: one second per save and eight unsettled operations per module. These saves and optional pre-admission spills stop starting new work once six operations are pending. Only original-output publishers can take the last two slots. On timeout or saturation the wrapper returns an excerpt with a storage diagnostic; async delivery keeps the first 4,000 characters and continues to the next completion. A late save can still write data, but cannot update the returned result or supply a link. Its slot remains occupied until settlement. This is not a command timeout or a hard deadline for synchronous I/O. No command is rerun.

## OutputSink semantics

- keeps a small in-memory UTF-8-safe tail buffer sized by `tools.bashOutputTailBytes` (1 KiB by default),
- retains a head window sized by `tools.bashOutputHeadBytes` (0 by default); a non-zero value opts Bash into head+tail middle elision,
- tracks total bytes/lines seen,
- if an artifact path exists and output overflows (or the file is already active), writes the stream up to the artifact hard cap; any omitted bytes are counted and disclosed instead of calling the artifact complete,
- when configured-secret redaction is active, artifact publication masks the complete source with the active redactor and fails closed (no artifact reference) if redaction is incomplete or the masked output cannot be stored completely,
- when memory threshold overflows, trims the in-memory buffer to the tail (UTF-8 boundary safe),
- marks `truncated` when overflow/file spill occurs.

`dump()` returns:

- `output` (possibly annotated prefix),
- `truncated`,
- `totalLines/totalBytes`,
- `outputLines/outputBytes`,
- `artifactId` if artifact file was active.
- `artifactTruncatedBytes` when the artifact hard cap omitted bytes.

### Long-output caveat

`BashTool` supplies the `tools.bashOutputTailBytes` budget (1 KiB by default) to `OutputSink`. Direct user bang commands continue to use the executor's shared 50 KiB tail plus the shared `tools.artifactHeadBytes` head window. Neither path enforces a hard line-count cap.

## Live tool updates and async jobs

Foreground streamed updates, PTY capture, managed async jobs, and monitor jobs all use the Bash retention policy resolved from the active `ToolSession`: the `tools.bashOutputTailBytes` UTF-8-safe tail (1 KiB by default) and `tools.bashOutputHeadBytes` head retention (0 by default) for final captured output. Foreground, async, and monitor progress callbacks use bounded tail previews; PTY live rendering remains in the custom overlay while its final capture uses the same `OutputSink` budgets.

When `async.enabled` is true and the call passes `async: true`, `BashTool` starts a managed Bash job, returns a running job result with a job id, and stores bounded completion output through the session managed-job path. Auto-backgrounding can start the same path after `bash.autoBackground.thresholdMs`.

### ACP client-terminal retention

When the connected client owns terminal execution, GJC requests the same bounded Bash output contract through `outputByteLimit`:

- the default request retains the last 1 KiB; ACP truncates from the beginning at a UTF-8 character boundary,
- `tools.bashOutputTailBytes` sets that requested tail limit,
- an `output` option requests at most 10 MiB (`DEFAULT_ARTIFACT_MAX_BYTES`, matching GJC's match-search window and artifact hard cap) instead of an unbounded stream; if the command exceeds that cap the client truncates from the beginning and GJC reports source truncation in the view (the match scope names the retained window and the result adds `(output truncated)`) and does not save the partial capture as a complete artifact,
- a non-zero `tools.bashOutputHeadBytes` value omits the client-side byte limit when no `output` option is set so GJC can receive the complete returned stream, apply local head+tail middle elision, and save the full returned output when artifact storage is available,
- if the client itself reports `truncated: true`, the returned bytes are already incomplete and GJC does not label an artifact made from that partial value as the full capture,
- poll updates and timeout output use the same local retention policy; a complete oversized timeout capture is saved before the bounded error is surfaced when artifact storage is available.

For an ACP result where the client reports `truncated: true`, a truncation notice without an `artifact://` link means GJC never received the full stream. Separately, when artifact allocation is unavailable, a complete local capture can remain without a link or diagnostic because SDK allocation wrappers may return an empty value; if an artifact writer/save operation is attempted and fails, it emits a bounded diagnostic without inventing an artifact URI.

## Result shaping, metadata, and error mapping

After execution:

1. `cancelled` handling:
   - if abort signal is aborted -> throw `ToolAbortError` (abort semantics),
   - else -> throw `ToolError` (treated as tool failure).
2. PTY `timedOut` -> throw `ToolError`.
3. retain only the final 1 KiB output window by default (or the configured `tools.bashOutputTailBytes` / `tools.bashOutputHeadBytes` retention budgets).
4. empty output becomes `(no output)`.
5. attach truncation metadata via `toolResult(...).truncationFromSummary(result, { direction: "tail" })`.
6. exit-code mapping:
   - missing exit code -> `ToolError("... missing exit status")`
   - non-zero exit -> `ToolError("... Command exited with code N")`
   - zero exit -> success result.

Success payload structure:

- `content`: text output,
- `details.meta.truncation` when truncated, including:
  - `direction`, `truncatedBy`, total/output line+byte counts,
  - `shownRange`,
  - `artifactId` when available.

Because built-in tools are wrapped with `wrapToolWithMetaNotice()`, truncation notice text is appended to final text content automatically; when truncation metadata includes an artifact reference, that notice can include an example such as `Full: artifact://<id>`.

## Rendering paths

## Tool-call renderer (`bashToolRenderer`)

`bashToolRenderer` is used for tool-call messages (`toolCall` / `toolResult`):

- collapsed mode shows visual-line-truncated preview,
- expanded mode shows all currently available output text,
- warning line includes the truncation reason and, when metadata has one, its `artifact://<id>` reference,
- timeout value (from args) is shown in footer metadata line.

### Caveat: full artifact expansion

`BashRenderContext` has `isFullOutput`, but current renderer context builder does not set it for bash tool results. Expanded view still uses the text already in result content (tail/truncated output) unless another caller provides full artifact content.

## User bang-command component (`BashExecutionComponent`)

`BashExecutionComponent` is for user `!` commands in interactive mode (not model tool calls):

- streams chunks live,
- collapsed preview keeps last 20 logical lines,
- line clamp at 4000 chars per line,
- shows truncation + artifact warnings when metadata is present,
- marks cancelled/error/exit state separately.

This component is wired by `CommandController.handleBashCommand()` and fed from `AgentSession.executeBash()`.

## Mode-specific behavior differences

| Surface                        | Entry path                                            | PTY eligible                                                         | Live output UX                                                           | Error surfacing                                  |
| ------------------------------ | ----------------------------------------------------- | -------------------------------------------------------------------- | ------------------------------------------------------------------------ | ------------------------------------------------ |
| Interactive tool call          | `BashTool.execute`                                    | Yes, when `pty=true` and UI exists and `GJC_NO_PTY!=1`                | PTY overlay (interactive) or streamed tail updates                       | Tool errors become `toolResult.isError`          |
| Print mode tool call           | `BashTool.execute`                                    | No (no UI context)                                                   | No TUI overlay; output appears in event stream/final assistant text flow | Same tool error mapping                          |
| ACP tool call (agent tooling)  | `BashTool.execute`                                    | Usually no UI -> non-PTY                                             | Structured protocol events/results                                      | Same tool error mapping                          |
| Interactive bang command (`!`) | `AgentSession.executeBash` + `BashExecutionComponent` | No (uses executor directly)                                          | Dedicated bash execution component                                       | Controller catches exceptions and shows UI error |

## Operational caveats

- Interceptor only blocks commands when suggested tool is currently available in context.
- If artifact allocation/storage is unavailable before a writer/save operation is attempted, truncation still occurs without an `artifact://` back-reference and may have no diagnostic because SDK allocation wrappers can return an empty value. If a writer/save operation is attempted and fails, Bash emits a bounded diagnostic; it never fabricates a reference.
- Shell session cache has no explicit eviction in this module; lifetime is process-scoped.
- PTY and non-PTY timeout surfaces differ:
  - PTY exposes explicit `timedOut` result field,
  - non-PTY maps timeout into `cancelled + annotation` summary.

## Implementation files

- [`src/tools/bash.ts`](../packages/coding-agent/src/tools/bash.ts) — tool entrypoint, input handling/interception, async and PTY/non-PTY selection, result/error mapping, bash tool renderer.
- [`src/tools/bash-command-fixup.ts`](../packages/coding-agent/src/tools/bash-command-fixup.ts) — optional removal of harmless trailing `head`/`tail` limiters before execution.
- [`src/tools/bash-interceptor.ts`](../packages/coding-agent/src/tools/bash-interceptor.ts) — interceptor rule matching and blocked-command messages.
- [`src/exec/bash-executor.ts`](../packages/coding-agent/src/exec/bash-executor.ts) — non-PTY executor, shell session reuse, cancellation wiring, output sink integration.
- [`src/tools/bash-interactive.ts`](../packages/coding-agent/src/tools/bash-interactive.ts) — PTY runtime, overlay UI, input normalization, non-interactive env defaults.
- [`src/session/streaming-output.ts`](../packages/coding-agent/src/session/streaming-output.ts) — `OutputSink`, `TailBuffer`, truncation/artifact spill, and summary metadata.
- [`src/tools/output-meta.ts`](../packages/coding-agent/src/tools/output-meta.ts) — truncation metadata shape + notice injection wrapper.
- [`src/session/agent-session.ts`](../packages/coding-agent/src/session/agent-session.ts) — session-level `executeBash`, message recording, abort lifecycle.
- [`src/modes/components/bash-execution.ts`](../packages/coding-agent/src/modes/components/bash-execution.ts) — interactive `!` command execution component.
- [`src/modes/controllers/command-controller.ts`](../packages/coding-agent/src/modes/controllers/command-controller.ts) — wiring for interactive `!` command UI stream/update completion.
- [`src/internal-urls/artifact-protocol.ts`](../packages/coding-agent/src/internal-urls/artifact-protocol.ts) — `artifact://<id>` resolution.
