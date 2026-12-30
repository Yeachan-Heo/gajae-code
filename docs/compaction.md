# Compaction and Branch Summaries

Compaction and branch summaries are the two mechanisms that keep long sessions usable without losing prior work context.

- **Compaction** rewrites old history into a summary on the current branch.
- **Branch summary** captures abandoned branch context during `/tree` navigation.

Both are persisted as session entries and converted back into user-context messages when rebuilding LLM input.

## Key implementation files

- `packages/agent/src/compaction/compaction.ts` (context-full summarization and handoff generation)
- `packages/agent/src/compaction/branch-summarization.ts`
- `packages/agent/src/compaction/pruning.ts`
- `packages/agent/src/compaction/utils.ts`
- `packages/agent/src/compaction/openai.ts`
- `packages/coding-agent/src/session/session-manager.ts`
- `packages/coding-agent/src/session/agent-session.ts`
- `packages/coding-agent/src/session/messages.ts`
- `packages/coding-agent/src/extensibility/hooks/types.ts`
- `packages/coding-agent/src/config/settings-schema.ts`

## Session entry model

Compaction and branch summaries are first-class session entries, not plain assistant/user messages.

- `CompactionEntry`
  - `type: "compaction"`
  - `summary`, optional `shortSummary`
  - `firstKeptEntryId` (compaction boundary)
  - `tokensBefore`
  - optional `details`, `preserveData`, `fromExtension`
- `BranchSummaryEntry`
  - `type: "branch_summary"`
  - `fromId`, `summary`
  - optional `details`, `fromExtension`

When context is rebuilt (`buildSessionContext`):

1. Latest compaction on the active path is converted to one `compactionSummary` message.
2. Kept entries from `firstKeptEntryId` to the compaction point are re-included.
3. Later entries on the path are appended.
4. `branch_summary` entries are converted to `branchSummary` messages.
5. `custom_message` entries are converted to `custom` messages.

Those custom roles are then transformed into LLM-facing user messages in `convertToLlm()` using the static templates:

- `packages/agent/src/compaction/prompts/compaction-summary-context.md`
- `packages/agent/src/compaction/prompts/branch-summary-context.md`
- `packages/agent/src/compaction/prompts/handoff-document.md`

## Compaction pipeline

### Triggers

Compaction/context maintenance can run in four ways:

1. **Manual context compaction**: `/compact [instructions]` calls `AgentSession.compact(...)`.
2. **Automatic overflow recovery**: after a same-model assistant error that matches context overflow.
3. **Automatic threshold maintenance**: after a successful turn when context exceeds the resolved threshold.
4. **Idle maintenance**: `runIdleCompaction()` can invoke the same auto-maintenance path with reason `"idle"`.

### Compaction shape (visual)

```text
Before compaction:

  entry:  0     1     2     3      4     5     6      7      8     9
        ┌─────┬─────┬─────┬──────┬─────┬─────┬──────┬──────┬─────┬──────┐
        │ hdr │ usr │ ass │ tool │ usr │ ass │ tool │ tool │ ass │ tool │
        └─────┴─────┴─────┴──────┴─────┴─────┴──────┴──────┴─────┴──────┘
                └────────┬───────┘ └──────────────┬──────────────┘
               messagesToSummarize            kept messages
                                   ↑
                          firstKeptEntryId (entry 4)

After compaction (new entry appended):

  entry:  0     1     2     3      4     5     6      7      8     9      10
        ┌─────┬─────┬─────┬──────┬─────┬─────┬──────┬──────┬─────┬──────┬─────┐
        │ hdr │ usr │ ass │ tool │ usr │ ass │ tool │ tool │ ass │ tool │ cmp │
        └─────┴─────┴─────┴──────┴─────┴─────┴──────┴──────┴─────┴──────┴─────┘
               └──────────┬──────┘ └──────────────────────┬───────────────────┘
                 not sent to LLM                    sent to LLM
                                                         ↑
                                              starts from firstKeptEntryId

What the LLM sees:

  ┌────────┬─────────┬─────┬─────┬──────┬──────┬─────┬──────┐
  │ system │ summary │ usr │ ass │ tool │ tool │ ass │ tool │
  └────────┴─────────┴─────┴─────┴──────┴──────┴─────┴──────┘
       ↑         ↑      └─────────────────┬────────────────┘
    prompt   from cmp          messages from firstKeptEntryId
```

### Overflow-retry vs threshold/idle maintenance

The automatic paths are intentionally different:

- **Overflow recovery**
  - Trigger: current-model assistant error is detected as context overflow and the error is not older than the latest compaction.
  - The failing assistant error message is removed from active agent state before retry.
  - Context promotion is tried first; if a configured larger model is available, the agent switches model and retries without compacting.
  - If promotion is unavailable and compaction is enabled, context-full compaction runs with `reason: "overflow"` and `willRetry: true`; handoff strategy is not used for overflow.
  - On success, agent auto-continues (`agent.continue()`) after compaction.

- **Threshold maintenance**
  - Trigger: successful, non-error assistant message whose adjusted context tokens exceed `resolveThresholdTokens(...)`.
  - Tool-output pruning can reduce the measured token count before threshold comparison.
  - Context promotion is tried before compaction.
  - If promotion is unavailable, auto maintenance runs with `reason: "threshold"` and `willRetry: false`.
  - With `compaction.strategy: "handoff"`, threshold maintenance starts a new handoff session instead of writing a compaction entry; if handoff returns no document without aborting, it falls back to context-full compaction.
  - On success, if `compaction.autoContinue !== false`, schedules an agent-authored developer prompt from `prompts/system/auto-continue.md`; immediately before that prompt executes, live enabled goal/todo/queue/length/workflow state is re-read and the prompt is skipped if no unfinished work remains.

- **Idle maintenance**
  - Trigger: `runIdleCompaction()` when not streaming or already compacting.
  - Uses `reason: "idle"` and does not auto-continue afterward.

### Pre-compaction pruning

Before compaction checks, tool-result pruning may run (`pruneToolOutputs`).

Default prune policy:

- Protect newest `40_000` tool-output tokens.
- Protect the newest `2` real user turns (`protectRecentTurns`; user or bashExecution boundaries) — nothing in those turns is pruned, including stale-classified entries.
- Require at least `20_000` total estimated savings.
- Never prune tool results from `skill` or `read` (a `read` result loses immunity only when a later read provably covers it — exact same-target repeats or explicit bounded ranges that contain the earlier explicit ranges; open-ended, `:raw`, `:conflicts`, and multi-range selectors never claim range coverage).

Pruned tool results are replaced with a notice that keeps the highest-signal fields, error-first (exit status, error line, path hint, then tail/counts), under an absolute digest budget:

- `[Output truncated - N tokens; exit=1; error=...]` (digest form)
- `[Output truncated - N tokens; full output: artifact://<id>] exit=1; error=...` (when the session artifact manager is available, the original output is spilled to a session artifact so pruning is reversible — the agent can re-read the full output via `artifact://<id>` instead of re-running the tool)

Pruning also returns the pruned originals (`PruneResult.originals`) so callers can persist them; `AgentSession` writes them as `<id>.<toolName>.log` artifact files and only commits a pruned entry that claims an artifact after its artifact write succeeds.

If pruning changes entries, session storage is rewritten and agent message state is refreshed before compaction decisions.

### State-aware summary context

Auto and manual compaction append best-effort session-state lines to the summarization request's `<additional-context>` (after extension-provided context): the active goal (objective + status), up to 5 active workflow skills with phases, and up to 10 open todos. This makes work-in-progress state survive compaction deterministically instead of relying on the summarizer inferring it from the transcript.

### Unfinished-work-gated auto-continue

When `compaction.autoContinue` is enabled, the post-compaction synthetic continue prompt is only scheduled when there is evidence of unfinished work: a goal whose status is exactly `active`, pending/in-progress todos, queued messages, the most recent assistant turn stopping on `length`, or a recognized workflow skill in an active nonterminal phase. Paused goals, terminal phases, explicitly continuation-inert integration phases, and unknown skills/phases do not qualify. Generic Ultragoal `blocked` remains active because blockers may be autonomously resolvable; a verified human wait is represented by a paused inline goal. When no qualifying evidence remains, continuation is skipped with an info notice, avoiding a full cold-context request after already-completed work.

### Boundary and cut-point logic

`prepareCompaction()` only considers entries since the last compaction entry (if any).

1. Find previous compaction index.
2. Compute `boundaryStart = prevCompactionIndex + 1`.
3. Adapt `keepRecentTokens` using measured usage ratio when available.
4. Run `findCutPoint()` over the boundary window.

Valid cut points include:

- message entries with roles: `user`, `assistant`, `bashExecution`, `hookMessage`, `branchSummary`, `compactionSummary`
- `custom_message` entries
- `branch_summary` entries

Hard rule: never cut at `toolResult`.

If there are non-message metadata entries immediately before the cut point (`model_change`, `thinking_level_change`, labels, etc.), they are pulled into the kept region by moving cut index backward until a message or compaction boundary is hit.

### Split-turn handling

If cut point is not at a user-turn start, compaction treats it as a split turn.

Turn start detection treats these as user-turn boundaries:

- `message.role === "user"`
- `message.role === "bashExecution"`
- `custom_message` entry
- `branch_summary` entry

Split-turn compaction generates two summaries:

1. History summary (`messagesToSummarize`)
2. Turn-prefix summary (`turnPrefixMessages`)

Final stored summary is merged as:

```markdown
<history summary>

---

**Turn Context (split turn):**

<turn prefix summary>
```

When the split turn directly follows a previous compaction, `messagesToSummarize` is empty and the previous summary is the whole history. The turn prefix is then merged into that summary with `compaction-update-summary.md`, in one request, and the stored summary is the merged result without a `Turn Context` section. Appending the prefix to the previous summary instead would grow the stored summary by one section each time a long turn is compacted again.

### Summary generation

`compact(...)` builds summaries from serialized conversation text:

1. Convert messages via `convertToLlm()`.
2. Serialize with `serializeConversation()`. Thinking and redacted thinking stay out; the one exception is the provider-published reasoning summary (`summaryText` only) of an OpenAI Responses thinking block marked with `summary` or `mixed` provenance, sent as `[Assistant reasoning summary]: ...`. Anthropic thinking stays out even with summarized display.
3. Wrap in `<conversation>...</conversation>`.
4. Optionally include `<previous-summary>...</previous-summary>`. A summary stored before #8204 can carry a copied `[Assistant thinking]: ...` part; everything from its label to the end of that summary is dropped from this outbound copy and from the summary context of later turns, and the stored summary is not rewritten.
5. Optionally inject hook context as `<additional-context>` list.
6. Execute summarization prompt with `SUMMARIZATION_SYSTEM_PROMPT`.

Prompt selection:

- first compaction: `compaction-summary.md`
- iterative compaction with prior summary: `compaction-update-summary.md`
- split-turn second pass: `compaction-turn-prefix.md`
- short UI summary: `compaction-short-summary.md`
- handoff document: `handoff-document.md` (used by `generateHandoff(...)`, not serialized compaction)

The first-compaction and iterative prompts state the computed whole-summary token limit and a `Verified findings` limit capped at 25% of that budget. When a generated or previous summary is still over budget, the safety net keeps the newest whole findings entries within that share and drops the oldest with a single omission note instead of failing compaction; the remaining budget stays available to the other sections.

The first-compaction, iterative, split-turn and handoff formats each record the user's language: a `User language:` line under `Constraints & Preferences`, or a `User Language` section in the split-turn prefix summary. A summary replaces the user's own messages, so this line is what the system prompt's `<response-language>` rule reads once no user message is left in context. It sits below `## Goal` because the display summary is the first paragraph of the stored summary.

A split turn that directly follows a compaction is merged into the previous summary, whose format preserves the recorded language, so it survives when the turn prefix has no user-written message. Summaries written before this line existed record no language; the system prompt then falls back to the user's words the summary quotes, or the agent's earlier replies in view.

Remote summarization modes:

- If `compaction.remoteEndpoint` is set and remote compaction is enabled, local summary generation POSTs the legacy shape:
  - `{ systemPrompt, prompt }`
  - Set `compaction.remoteEndpointMaxTokens` to `true` only when the endpoint accepts the optional output cap; the request then also includes `maxTokens`, the maximum summary output tokens the endpoint should return. Legacy endpoints that reject unknown fields keep working with the default `false`.
- Expects JSON containing at least `{ summary }`. The client bounds the summary to the model output budget, including a restored recorded language line, instead of failing compaction or persisting an oversized summary.
- For OpenAI/OpenAI code provider models, compaction first tries the provider-native `/responses/compact` endpoint when remote compaction is enabled. It preserves provider replacement history in `preserveData.openaiRemoteCompaction` and falls back to local summarization if that native request fails.
- For first-party Anthropic models that support on-demand compaction (`supportsAnthropicOnDemandCompaction`), when remote compaction is enabled, no `remoteEndpoint` is set, and the caller passes the live `systemPrompt` (and `tools`), compaction sends one request with `compaction: {type: "summarize", instructions}` and the `compact-2026-09-04` beta header (`packages/agent/src/compaction/anthropic.ts`). The request carries the previous summary message, the summarized messages, and the turn prefix converted like a normal turn, so signed thinking blocks go out unchanged and the server-side summarizer reads them. `instructions` is `compaction-native-instructions.md` around `SUMMARIZATION_SYSTEM_PROMPT` and the summary prompt selected exactly like the local path (a caller prompt override wins; otherwise the update prompt when a previous summary exists, with a note that the summary arrives as the conversation's first message; the plain prompt otherwise; at most 16,384 characters). The returned `compaction` block text becomes the whole summary (history and split-turn prefix in one); the signed block is not replayed. The provider flags the response as compaction only when the raw stop reason was `compaction` or a `compaction` block actually streamed; any other `stop` reply (a proxy that ignored the beta or the compaction field answering the last user turn) is rejected and falls back to the local summary with the reason sent to the remote-compaction health hook. A refusal, an empty reply, `max_tokens`, `tool_use`, or an HTTP error falls back the same way.
  The request is built like the ordinary turn that precedes it, because a thinking signature is bound to the system prompt, the tools list and every earlier message: the tools pass through the same intent-field normalization (`intentTracing`), and the history goes through the session's own pre-request pipeline (`requestConvertToLlm`: extension `context` transform, image annotation, provider message normalization) over the persisted history; the transform may observe that history but not change it (see below). The messages a turn sends but the session never persists (the project-context and MCP-instruction copies, the memory recall, the peer roster) are never part of the request: the server's summary is stored in the session and replayed after a reload, so request-scoped content must not reach it, the same boundary the local summary keeps. A thinking signature is bound to everything that preceded it, so when one of those messages sits before signed thinking inside the summarized part (whether or not an ordinary request would replay that thinking), the signed history cannot be rebuilt without it: the native request is not sent and compaction uses the local summary, with the request-scoped types named in the reason. Nothing is stripped from the request to make it fit. The guard checks only the live prefix through the last summarized message, not the kept tail. If the persisted history cannot be matched to that prefix, compaction stays local. In a reopened session, request-scoped messages are absent from both histories, so they can match even when the transcript contains signed thinking. The native request is then attempted. If the server rejects a signature because its original context is missing, compaction falls back to the local summary. After an earlier compaction the history starts with the live previous-summary message itself (its timestamp, token count and short summary) followed by the messages that compaction kept; the update prompt holds no other copy of that summary, so it has to be there unchanged. An extension `context` transform may add or rewrite content that exists only in the request, and nothing marks it by type; the summary is stored, so the native request carries the persisted history exactly as it is, and a transform that adds, removes or rewrites any message (that summary included) leaves the summary to the local path, with the reason named in the health hook. The transform is handed a copy of the history and its result is compared with an untouched one, so a handler that edits its input in place is caught as well, and the local path summarizes the messages unchanged. A transform that only observes the history, or returns it unchanged, does not.
  The request goes out as the conversation stands: it may end on an assistant turn (the API only rejects a trailing unanswered tool call), and the synthetic trailing `Continue.` user turn that ordinary assistant-final requests carry is not appended there, so the summarizer never reads it as a user reply. The provider's thinking replay repairs never pre-strip thinking from a compaction request: neither the proactive rebuild that drops native thinking when the latest assistant turn would lose a thinking block on the wire, nor the session-wide repair scope recorded after an ordinary turn's rejection, nor a reactive retry after a thinking rejection. The request carries the surviving signed thinking; a server rejection reaches compaction and falls back to the local summary with the reason named in the remote-compaction health hook, and no session-wide thinking repair is recorded for later ordinary turns.
  The request carries the reasoning level the session's ordinary turns send (`SummaryOptions.turnReasoning`, set when the compaction model is the session model; any other compaction model uses the maintenance level `high`). Anthropic includes the effort in the cached prompt prefix, so a native request at another effort does not read the conversation cache the turns built and writes the whole history again; at the turns' effort it reads the history from the cache, as far as the history is the turns' own: a request that leaves out request-scoped messages (see above) differs from the turns' requests from the first of them on, so it reads only the system prompt and the tools from the cache and writes the rest. The other differences from a turn (the `compaction` field, the output token limit, the compaction beta header, a history that ends on an assistant turn) were measured not to change the cache lookup. The local summary request has its own system prompt and a single serialized message, so it cannot read the conversation cache by construction.
  When a caller supplies a pre-built Anthropic `client`, the branch that skips the client-level beta setup sends the compaction beta as a request-level `anthropic-beta` header on `messages.create`, merged with the injected client's own default betas (the SDK replaces same-name header values between header sources, so the request-level value carries the client's defaults plus the compaction beta, each once); the beta reaches the API on both client paths (the built-client path keeps it in the client defaults and never receives the request-level duplicate).

### Handoff generation

`packages/agent/src/compaction/compaction.ts` also exports `generateHandoff(...)`. Handoff generation uses the same `completeSimple(...)` oneshot style as summarization, but it preserves the live agent cache prefix by sending the active system prompt, tool array, and real LLM message history, then appending one agent-attributed `user` message containing the handoff prompt. It forces `toolChoice: "none"` and returns joined text blocks directly.

Handoff does not write a `CompactionEntry`. `AgentSession.handoff()` owns the session transition: it starts a new session, injects the generated document as a visible `custom_message` with `customType: "handoff"`, and rebuilds agent messages from that new session.

### File-operation context in summaries

Compaction tracks cumulative file activity using assistant tool calls:

- `read(path)` → read set
- `write(path)` → modified set
- `edit(path)` → modified set

Cumulative behavior:

- Includes prior compaction details only when prior entry is pi-generated (`fromExtension !== true`).
- In split turns, includes turn-prefix file ops too.
- `readFiles` excludes files also modified.

Summary text gets file tags appended via prompt template:

```xml
<read-files>
...
</read-files>
<modified-files>
...
</modified-files>
```

### Persist and reload

After summary generation (or hook-provided summary), agent session:

1. Appends `CompactionEntry` with `appendCompaction(...)` for context-full maintenance; handoff strategy creates a new session and injects a handoff `custom_message` instead.
2. Rebuilds display context from the active leaf via `buildDisplaySessionContext()`.
3. Replaces live agent messages with rebuilt context.
4. Emits `session_compact` hook event.

## Branch summarization pipeline

Branch summarization is tied to tree navigation, not token overflow.

### Trigger

During `navigateTree(...)`:

1. Compute abandoned entries from old leaf to common ancestor using `collectEntriesForBranchSummary(...)`.
2. If caller requested summary (`options.summarize`), generate summary before switching leaf.
3. If summary exists, attach it at the navigation target using `branchWithSummary(...)`.

Operationally this is commonly driven by `/tree` flow when `branchSummary.enabled` is enabled.

### Branch switch shape (visual)

```text
Tree before navigation:

         ┌─ B ─ C ─ D (old leaf, being abandoned)
    A ───┤
         └─ E ─ F (target)

Common ancestor: A
Entries to summarize: B, C, D

After navigation with summary:

         ┌─ B ─ C ─ D ─ [summary of B,C,D]
    A ───┤
         └─ E ─ F (new leaf)
```

### Preparation and token budget

`generateBranchSummary(...)` computes budget as:

- `tokenBudget = model.contextWindow - branchSummary.reserveTokens`

`prepareBranchEntries(...)` then:

1. First pass: collect cumulative file ops from all summarized entries, including prior pi-generated `branch_summary` details.
2. Second pass: walk newest → oldest, adding messages until token budget is reached.
3. Prefer preserving recent context.
4. May still include large summary entries near budget edge for continuity.

Compaction entries are included as messages (`compactionSummary`) during branch summarization input.

### Summary generation and persistence

Branch summarization:

1. Converts and serializes selected messages.
2. Wraps in `<conversation>`.
3. Uses custom instructions if supplied, otherwise `branch-summary.md`.
4. Calls summarization model with `SUMMARIZATION_SYSTEM_PROMPT`.
5. Prepends `branch-summary-preamble.md`.
6. Appends file-operation tags.

Result is stored as `BranchSummaryEntry` with optional details (`readFiles`, `modifiedFiles`).

## Extension and hook touchpoints

### `session_before_compact`

Pre-compaction hook.

Can:

- cancel compaction (`{ cancel: true }`)
- provide full custom compaction payload (`{ compaction: CompactionResult }`)

### `session.compacting`

Prompt/context customization hook for default compaction.

Can return:

- `prompt` (override base summary prompt)
- `context` (extra context lines injected into `<additional-context>`)
- `preserveData` (stored on compaction entry)

### `session_compact`

Post-compaction notification with saved `compactionEntry` and `fromExtension` flag.

### `session_before_tree`

Runs on tree navigation before default branch summary generation.

Can:

- cancel navigation
- provide custom `{ summary: { summary, details } }` used when user requested summarization

### `session_tree`

Post-navigation event exposing new/old leaf and optional summary entry.

## Runtime behavior and failure semantics

- Manual compaction aborts current agent operation first.
- `abortCompaction()` cancels both manual and auto-compaction controllers.
- Auto compaction emits start/end session events for UI/state updates.
- Auto compaction can try multiple model candidates and retry transient failures; long retry delays prefer the next candidate when one is available.
- Overflow errors are excluded from generic retry path because they are handled by context promotion/compaction.
- If auto-compaction fails:
  - overflow path emits `Context overflow recovery failed: ...`
  - threshold path emits `Auto-compaction failed: ...`
- Branch summarization can be cancelled via abort signal (e.g., Escape), returning canceled/aborted navigation result.

## Settings and defaults

From `settings-schema.ts`:

- `compaction.enabled` = `true`
- `compaction.strategy` = `"context-full"` (`"handoff"` and `"off"` are also supported)
- `compaction.reserveTokens` = `16384`
- `compaction.keepRecentTokens` = `20000`
- `compaction.autoContinue` = `true` (gated on unfinished work; see above)
- `compaction.remoteEnabled` = `true`
- `compaction.remoteEndpoint` = `undefined`
- `compaction.remoteEndpointMaxTokens` = `false`
- `compaction.thresholdPercent` = `-1` and `compaction.thresholdTokens` = `-1`; when no positive override is set and adaptive mode is disabled, the default auto-compaction threshold is `min(contextWindow - max(15% of contextWindow, reserveTokens), 300,000)`. While opt-in context promotion is active, the promoted model uses its uncapped reserve-based threshold to benefit from the larger context window.
- `compaction.adaptive.enabled` = `false`
- `compaction.adaptive.baseThresholdPercent` = `85`, `compaction.adaptive.aggression` = `0.15`, `compaction.adaptive.turnWindow` = `15` minutes, and `compaction.adaptive.minThresholdPercent` = `50`; when enabled, the adaptive base replaces the sentinel reserve-based percentage and is lowered only for sustained high-context, high-call-rate sessions
- `compaction.idleEnabled` = `false` (when enabled, idle maintenance rewrites history with reason `"idle"` and never auto-continues)
- `branchSummary.enabled` = `false`
- `branchSummary.reserveTokens` = `16384`

These values are consumed at runtime by `AgentSession` and compaction/branch summarization modules.
