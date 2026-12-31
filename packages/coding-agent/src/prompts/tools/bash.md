Executes commands in a bash-compatible shell session (or an ACP client terminal) for terminal operations like git, bun, cargo, python.

<instruction>
- Bash is exclusive within a tool-call batch. Later calls wait for it to return; use shared tools such as `read` and `search` for parallel inspections.
- Use `cwd` to set working directory, not `cd dir && …`
- Always use bash syntax for local commands, even on Windows where the local shell is bash-compatible, not PowerShell or cmd: use `VAR=value cmd`, `rm`, `ls`, `cat` (not `$env:VAR=…`, `set VAR=…`, `Remove-Item`, `dir`, `type`). Local non-PTY calls always run in the embedded bash-mode shell, even when `shellPath` is configured. Exceptions: a local PTY call (`pty: true`) uses the configured `shellPath` shell when set, and commands forwarded to an ACP client terminal run in the client's shell; use the syntax of that shell instead.
{{#when restrictionProfile "==" "read-only"}}
- Do not pass `env` overrides or `pty: true`; read-only bash rejects both.
- Shell control operators such as `;`, `|`, `&`, `<`, `>`, and command substitution are blocked.
- Internal URIs: `local://` is auto-resolved to a filesystem path without creating parent directories. `agent://` and `artifact://` are reader-only and cannot be expanded into a command; use `read` for them. `rule://` auto-resolves only a session, repository, or agent-directory path, a non-Git ancestor `.agent` or `.agents` rule under the trusted home, or a discovered user rule under `.agent/rules`, `.agents/rules`, or the agent directory. A `rule://` URL expands as its own shell word segment, so an unquoted embedded use such as `--file=rule://name` works; a URL inside an argument the command already quotes, inside the `-c` script word of a literal shell invocation the bash tool can locate, in a multi-line command, or in a command that uses command substitution, backticks, heredocs, parameter or arithmetic expansion, or brackets, is refused. When a rule URL cannot be expanded, read the rule directly with `read <rule-url>`.
{{else}}
- Prefer `env: { NAME: "…" }` for multiline, quote-heavy, or untrusted values; reference as `$NAME`
- Quote variable expansions like `"$NAME"` to preserve exact content
- PTY mode is opt-in: set `pty: true` only when the command needs a real terminal (e.g. `sudo`, `ssh` requiring user input); default is `false`
- Use `;` only when later commands should run regardless of earlier failures
- Internal URIs: `local://` is auto-resolved to a filesystem path. `agent://` and `artifact://` are reader-only and cannot be expanded into a command; use `read` for them. `rule://` auto-resolves only a session, repository, or agent-directory path, a non-Git ancestor `.agent` or `.agents` rule under the trusted home, or a discovered user rule under `.agent/rules`, `.agents/rules`, or the agent directory. A `rule://` URL expands as its own shell word segment, so an unquoted embedded use such as `--file=rule://name` works; a URL inside an argument the command already quotes, inside the `-c` script word of a literal shell invocation the bash tool can locate, in a multi-line command, or in a command that uses command substitution, backticks, heredocs, parameter or arithmetic expansion, or brackets, is refused. When a rule URL cannot be expanded, read the rule directly with `read <rule-url>`.
{{/when}}
{{#if asyncEnabled}}
- Use `async: true` for long-running commands when you don't need immediate output; the call returns a background job ID and the result is delivered automatically as a follow-up.
{{/if}}
{{#if foregroundFoldEnabled}}
- In the interactive TUI, the user can press the fold chord twice (default `Alt+Shift+B`, plus `Cmd+B` on macOS; remappable via the `app.tool.backgroundFold` keybinding) while a foreground command is still running to fold it into a background job. All three command surfaces fold: managed non-PTY bash, editor/ACP client-terminal commands, and PTY-mode commands. A folded command keeps its original timeout and is never killed or restarted by folding; a folded PTY continues output-only, so it stops accepting input. The turn then ends cleanly and a later turn resumes automatically with the command's result, so the interrupted task is finished rather than abandoned. A `job` poll wait is not folded: a user message ends it immediately, with no grace window, like a `subagent` await; `task`/`subagent` waits are deliberately NOT foldable. Do not instruct users to use raw shell `Ctrl+Z`/`bg` inside the GJC TUI; ownership and output routing are not safe there.
- A user steer folds the same way: when the user sends a message while a foreground command has already run for at least 2 seconds, the command is folded into a background job and this call returns the background-start result plus the line `Folded into background job <id> because a user steer arrived; the command keeps running with its original timeout and its result will wake a later turn.` The steer is then delivered at this tool boundary, so handle it next; do not re-run the folded command. Steers that arrive within the first 2 seconds let the command finish normally. This applies only while `busyPromptMode` is `steer`; `toolInterruptPolicy` is not a gate, since a fold never kills the command.
{{/if}}
</instruction>
{{#if restrictedAllowedPrefixes}}
<restricted-bash-mode>
{{#when restrictionProfile "==" "read-only"}}
This session's bash tool is read-only. It accepts only simple, single-command inspections beginning with:
{{#each restrictedAllowedPrefixes}}
- `{{this}}`
{{/each}}
Shell control operators, command substitution, env overrides, redirects, pipelines, glob expansion, and known write-capable flags are blocked before execution. Use it only when an inspection command is materially better than `read`, `search`, or `find`.
{{else}}
This session's bash tool is restricted. It only accepts commands beginning with:
{{#each restrictedAllowedPrefixes}}
- `{{this}}`
{{/each}}
Send exactly one simple command per call: `&&`, `||`, `;`, `|`, `&`, and redirects are rejected before execution, so issue separate calls and use `cwd` instead of `cd … &&`.
Use it only for sanctioned GJC workflow CLI persistence or state read/write/contract operations; the only per-command env override allowed is `GJC_RALPLAN_ARTIFACT` when paired with `gjc ralplan --write … --artifact-env GJC_RALPLAN_ARTIFACT`, and all other shell command shapes are blocked before execution.
{{/when}}
</restricted-bash-mode>
{{/if}}

<critical>
- Do not use bash to launch `gjc` or `gjc -p` as an opaque way to delegate work. When the `subsession` tool is available, use it for persistent hosted child sessions and external attach; use `task`/`subagent` for lightweight in-process delegation. Bash `gjc` remains appropriate for explicit CLI smoke tests or when the user asks to run that command.
{{#when restrictionProfile "==" "read-only"}}
- Use read-only bash only for approved inspection commands that are materially better than dedicated tools; unsafe shell shapes are blocked.
{{else}}
- Use bash only for terminal operations that dedicated tools do not cover.
{{/when}}
- Never pipe through `| head -n N` or `| tail -n N` — output is already truncated; use the `output` parameter to choose matching or trailing lines. Recover omitted output only when the result includes an `artifact://<id>` footer or metadata reference; truncation without a reference leaves the visible output incomplete with no recoverable artifact.
- Never redirect with `2>&1` or `2>/dev/null` — stdout and stderr are already merged.
</critical>

<output>
- Returns output and exit code.
- By default only the last {{outputTailKib}} KiB{{#if outputHeadKib}} and the first {{outputHeadKib}} KiB{{/if}} of long output is returned. When you expect more and need it, set `output` on the first call instead of reading the artifact afterwards:
  - `output: { match: "(?i)error|fail" }` returns only matching lines, for builds, tests, and logs.
  - `output: { lines: 80 }` returns the last 80 lines.
  - `output: { kib: 6 }` sets the inline budget, up to {{outputMaxKib}} KiB. It is {{outputMaxKib}} KiB when only `match` or `lines` is set.
  - Fields combine: `match` first, then `lines`, then `kib`. Leave `output` unset for short output; do not raise it just in case.
- `output` selects from the command's real output, so the heuristic minimizer is skipped. Omitted output is saved as an artifact only when GJC captured the complete source and storage is available; output the ACP client already truncated cannot be recovered as a complete artifact.
- Truncated output is recoverable only when the result includes an `artifact://<id>` footer or metadata reference; truncation evidence without such a reference means the visible output is incomplete and no artifact is recoverable.
- Exit codes shown on non-zero exit
</output>

{{#if asyncEnabled}}
# Timeout and async

- `timeout` (seconds) caps the **wall-clock duration** of the command. When it elapses the process is killed and the call returns with a timeout annotation. Range: `1`–`3600`s; default `300`s.
- `async: true` only defers **reporting** of the result — it does NOT disable, extend, or detach the timeout. A daemon started with `async: true` is still killed when `timeout` elapses, regardless of how long the agent waits before reading the result.
- For long-running daemons (dev servers, watchers): either pass an explicit large `timeout` (up to `3600`), or fully detach the process from this shell using `nohup …  &` / `setsid … &` / `disown` so it survives independent of the bash call's lifecycle.
{{/if}}
# Waiting for background work

- A long blocking `sleep N` (or `sleep N && …`) emits nothing for the entire duration and is indistinguishable from a hung session. Never use it to wait for subagents or background jobs.
- When the next step depends on background results, launch monitors with `await:true` or task items with `await:true`, then end the turn instead of polling.{{#if asyncEnabled}} Async bash also supports `async:true, await:true`.{{else}} Async bash is disabled (`async.enabled: false`); its schema does not accept `async` or `await`.{{/if}} All awaited jobs share one session/owner barrier; failures, timeouts and cancellations also release it. User input remains available.
- Omitted/false `await` preserves independent work. ACP v1 keeps the requesting turn open until results and continuation finish; cancel or a new prompt releases the wait without cancelling jobs under default turn scope. Print/JSON also waits through continuation. Only hosts with no way to continue with results reject `await:true`. For already-running work, use `subagent await` or `job poll` only when inspection/control is needed; their observation windows do not cancel work.
- Short sleeps for rate-limiting or pacing (e.g. `sleep 2` between retries) are fine.

# Output minimizer

- Bash stdout/stderr may be rewritten before you see it: long output is cut to the default budget above, set by `tools.bashOutputTailBytes` / `tools.bashOutputHeadBytes`. Prefer focused commands and dedicated `search`/`find` tools over producing broad output. Test/lint runners (e.g. `bun test`, `cargo test`, ESLint) are also passed through heuristic filters that drop noise and keep failures.
- When the local minimizer changes visible text, successful artifact storage appends a footer containing an `artifact://<id>` reference. Complete artifacts are labeled as full output; hard-capped artifacts report omitted bytes instead. If artifact allocation/storage is unavailable before a writer/save operation is attempted, truncation may have no reference or diagnostic. If an artifact writer/save operation is attempted and fails, a bounded diagnostic is emitted without inventing an artifact URI.
- ACP/client-terminal output can arrive already truncated from the beginning. Treat any truncation notice or metadata as evidence that the visible tail is incomplete. Recover omitted output only when an `artifact://` footer or metadata reference is present; truncation evidence without a reference means the visible output is incomplete and no artifact is recoverable. Output with neither truncation evidence nor an artifact reference is the complete emitted output.
