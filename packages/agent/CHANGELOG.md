# Changelog

## [Unreleased]

## [0.24.5] - 2027-01-02

## [0.24.4] - 2027-01-01

## [0.24.3] - 2026-12-30

## [0.24.2] - 2026-12-30

### Added

- Preserve client audio results through tool execution and keep private recordings out of remote compaction checkpoints.

- Preserve native video tool results through execution and pair video calls with their outputs during OpenAI remote compaction (#8825).

- Preserve private workspace video references across tool execution while excluding their samples from remote compaction.

- `AgentOptions.disableReasoning` carries an explicit thinking-level Off to provider stream options instead of collapsing it into an omitted effort.

- Added `AgentPromptOptions.startRefusal`: a run refused before it starts. The queued batch it would consume is still dequeued and reported `not-started` with that error, which the call then throws, without a provider request.

### Changed

- Compaction summary and update-summary prompts now include a `## Verified findings` section recording `path:lines ->` source-backed findings (including `checked, no problem`) as unverified notes to re-check, so compaction keeps prior checks without treating carried-forward claims as proof; generated-summary output clipping also preserves Verified findings or fails explicitly instead of dropping them (#8784).

- Key `convertedContextCache` on stable context tokens instead of per-step config objects, store compact 64-bit message hashes, and stage incremental streaming deltas in `ManagedAttemptTransaction` to avoid O(T^2) full-message cloning during streaming.
- Eliminate redundant per-turn `JSON.stringify` walks in `StablePrefix` and `PromptPrefixTracker` while keeping `#snapshot.tools` deeply frozen and preserving extensible `tool.parameters` views for provider schema symbol stamps.
- Replace root `@gajae-code/ai` barrel imports in `branch-summarization` with direct subpath imports.

- Optimized `PromptPrefixTracker` hot-path prefix telemetry tracking to reduce per-turn allocation and hashing overhead.

- Switched `@gajae-code/agent-core` internal imports from `@gajae-code/ai` to `@gajae-code/ai/core` and lazy-loaded the OpenAI Codex request serializer inside remote compaction.

- Extract zero-dependency `@gajae-code/agent-core/intent` leaf for `INTENT_FIELD`, stream and bound large conversation transcripts inside `generateSummary` / `generateTurnPrefixSummary` to avoid multi-copy compaction memory spikes, eliminate duplicate `structuredClone` calls on streaming assistant deltas in `agent-loop`, and cache deeply-frozen plain-JSON digests with SIMD `Bun.hash.xxHash64` acceleration in `PromptPrefixTracker`.

### Fixed

- Forward `onProviderDispatch` through compaction summaries, handoff, branch summaries, and remote compaction sends, preserving local refusal provenance and treating refused dispatches as terminal instead of retrying or falling back (#8599).

- Codex inline compaction now charges a fixed image token estimate instead of counting base64 image data as text, shortens oversized retained user text with a truncation marker instead of dropping it, and keeps retained turns within the 64,000-token budget (#8842).

- Codex inline compaction now sends the session's reasoning effort level through the same request serializer as a normal turn (including off and persistent levels), retries transient HTTP/stream failures up to twice with abortable backoff and a capped `Retry-After`, reuses the payload hook result across retries, and discards partial output from failed attempts before falling back to the local summary (#8843).

- Compaction summaries no longer fail when `Verified findings` exceed the model output budget: both summary prompts state the whole-summary and findings token limits (25% share for findings), and an over-budget summary drops the oldest findings entries with one omission note instead of throwing.

- An unresolved legacy `_i` pseudo-tool call now still reports the missing-name intent guidance instead of treating `_i` as an arbitrary invalid tool name (#8936).

- Stop the agent turn with a clear tool-admission error after repeated batches where every tool call is rejected by tool admission, instead of feeding the same rejection back to the model indefinitely (#8991).

- Tool progress updates produced after the originating run stream ended are now published through `AgentLoopConfig.onLateToolUpdate` instead of being dropped. Background jobs retain their update callback past `agent_end`, so final completion, failure, and cancellation states now reach session listeners and transcript cards.

## [0.24.1] - 2026-12-26

### Fixed

- Codex inline compaction now serializes the live provider context (real agent system prompt, tools, and messages) through the normal Codex request serializer instead of the summarization system prompt, and filters user-authored messages before serialization when rebuilding retained replacement history (#8669).

## [0.24.0] - 2026-12-25

### Added

- Expose optional `cache` (`AgentRunCacheSummary`) on `AgentRunSummary` with aggregate `hitRate`, `firstStepInputTokens`, `firstStepCachedInputTokens`, `warmStart`, `warmStartRuns`, `runs`, and `partial`, and emit corresponding `pi.gen_ai.usage.*` OpenTelemetry span attributes on `invoke_agent`. First-step metrics use the lowest non-negative chat step number rather than completion order, so concurrent steps sharing one collector still report the logical first step; a run whose chats carry no step number reports `0` first-step tokens and `warmStart: false`. `runs` counts the constituent runs that carry cache detail; when aggregation also folds in legacy summaries without it, `partial` is true and `hitRate` still covers every input.

- Context compaction on first-party Anthropic models that support on-demand compaction now asks the API to summarize the conversation as the model saw it: the same message conversion as a normal turn (signed thinking blocks unchanged), the live system prompt and tools (new `SummaryOptions.systemPrompt` and `tools`), and the summary prompt as `instructions`, selected exactly like the local path: a caller prompt override wins, otherwise the update prompt governs when a previous summary exists (so an iterative native compaction preserves the content of the prior summary, whose discarded turns exist only there), and the plain prompt otherwise. The server-side summarizer reads the earlier thinking, so decisions, reasons, and plans that only appeared there can survive compaction without pasting thinking text into a summarization prompt (#8204). The returned summary text replaces the history and turn-prefix summaries. The signed `compaction` block is preserved in the compaction entry's provider payload and replayed unchanged first on later requests when the model and endpoint support it (the first-party Anthropic API or the same configured Foundry endpoint); on other models or endpoints the readable summary is used instead and retained thinking is marked stale. A refusal, an empty `end_turn`, `max_tokens`, `tool_use`, or an HTTP error falls back to local summarization and records the reason through the remote-compaction health hook. `compaction.remoteEnabled: false`, a configured `compaction.remoteEndpoint`, or a caller without the live system prompt keeps local summarization.
- When the server rejects the compaction request's replayed thinking signatures (HTTP 400), compaction falls back to the local summary and the health hook names the rejected thinking signature, instead of reporting a silently repaired thinking-free summary as success.
- A `stop` reply without compaction proof (a proxy that ignored the beta or the compaction field and answered the last user turn) is no longer accepted as the summary: the native path rejects it and falls back to the local summary, with the reason recorded through the remote-compaction health hook.
- The native compaction request is now built the way an ordinary turn builds its request: tools pass through the same intent-field normalization (`SummaryOptions.intentTracing`), and the history goes through the session's own pre-request pipeline (extension `context` transform, image annotation, provider message normalization; `SummaryOptions.requestConvertToLlm`) over the persisted history. A thinking signature is bound to the tools list and the earlier messages, so the previous request, which sent tools without the intent field, was rejected with HTTP 400 on default settings. The request-scoped messages a turn sends but the session never persists (project context, MCP instructions, memory recall, peer roster) are never part of it, because the server's summary is stored and replayed after a reload: when one of them precedes signed thinking in the summarized part (whether or not an ordinary request would replay it), no native request is sent and compaction uses the local summary, with the reason named in the health hook; nothing is stripped from the request to make it fit. The project context is built for every turn and precedes the first prompt of every session, so the request goes out only when the summarized part holds no signed thinking block. When the persisted history cannot be matched to the live conversation, compaction falls back to the local summary without sending a native request. On a session that was compacted before, the history starts with the previous summary message the session holds (its own timestamp, token count and short summary, not a rebuilt copy) followed by the messages that compaction kept, so an extension that filters messages by timestamp or size sees what an ordinary turn shows it. The extension `context` transform may observe that history but not change it: it can add or rewrite content that exists only in the request, which nothing marks by type, so a transform that adds, removes or rewrites any message (the previous summary included) leaves the summary to the local path, with the reason named in the health hook. The transform is handed a copy of the history and its result is compared with an untouched one, so a handler that edits its input in place is caught as well, and the local path summarizes the messages unchanged.
- The native compaction request now carries the reasoning level the session's ordinary turns send (`SummaryOptions.turnReasoning`, supplied when the compaction model is the session model) instead of the maintenance level `high`. Anthropic includes the effort in the cached prompt prefix, so the request at another effort did not read the conversation cache the turns had built and wrote it again; at the turns' effort it reads the history from the cache as far as the history is the turns' own (a request that leaves out request-scoped messages differs from the turns' requests from the first of them on). A compaction model that is not the session model keeps the maintenance level.
- The native compaction request also passes the session's `before_provider_request` payload hook (`SummaryOptions.onPayload`), so extensions that shape or redact provider payloads apply to the live system prompt and tools on the compaction request, not only on ordinary turns.

- Added `ThinkingLevel.Persistent`, mapping to the opt-in `persistent` effort level for supported persistent-reasoning models.

### Changed

- The injected intent argument is now `intent` (appended to tool schemas instead of forced first), omitted for DeepSeek models, and skipped when a tool schema already defines its own `intent` argument.
- Union-root tool schemas are left untouched instead of receiving a root `intent` property beside `anyOf`/`oneOf`.

### Fixed

- Recover `_i` intent pseudo-tool-calls from any provider before tool dispatch, and report a missing tool name instead of `Tool _i not found` when the real call cannot be reconstructed (#7465).

- Normalized tools now preserve `customFormat` and `customWireName` metadata from prototype getters, keeping provider wire dispatch and custom-wire permission checks aligned with the original tool contract.

- A `deepseek_malformed_tool_call` completion now gets the one-shot retry for every provider, not only Venice. When the rejected attempt had already streamed only reasoning before the leaked markup, it is closed as an empty message marked `retried_attempt` before the retry, so the retry still runs instead of the turn ending silently. That marked message renders as a silent abort and is left out of later requests, so it adds no `<turn-aborted>` guidance to the next turn. An attempt that already published answer text is not retried and ends with the `deepseek_malformed_tool_call` error, because streaming clients such as ACP cannot retract text they have already shown.

## [0.23.4] - 2026-12-20

## [0.23.3] - 2026-12-19

## [0.23.2] - 2026-12-19

## [0.23.1] - 2026-12-19

### Fixed

- Codex remote compaction now targets the canonical `/codex/responses` route when the configured base URL already ends in `/codex/responses/`, instead of keeping the trailing slash.

- Remote compaction now works for `openai-codex` models. The ChatGPT Codex backend answers `/codex/responses/compact` with 404, so every Codex compaction silently fell back to a full local summary at high reasoning effort, which took minutes per compaction. It now streams the history to `/codex/responses` with a trailing `compaction_trigger` item, the way codex-rs compacts, and keeps the returned encrypted `compaction` item after the user's own messages.

- A provider refusal or provider safety stop during the compaction summary is now raised as a typed `SummarizationRefusedError` instead of a generic error, so the manual compaction fallback-model chain can recognize the deterministic refusal and move to the next candidate model (#8204).
- Refusal and safety-flag message labels are now matched as complete labels only, so an incidental error that merely begins with one of them (for example a truncated transport error starting with `Refusal (`) stays an ordinary failure instead of being classified as a deterministic refusal (#8204).
- When one of the two concurrent split-turn summaries fails, `compact()` now aborts the other summary request and waits for it to settle before rejecting, so a caller that moves on to another candidate model or retries never overlaps a request from the failed attempt (#8204).
- Summarization refusal classification now requires the first-party adapter's authenticated provider-safety-stop provenance before either `errorKind` or legacy refusal labels can advance the fallback candidate chain, so unauthenticated custom-provider labels remain ordinary failures.

- Merge a split turn that directly follows a compaction into the previous summary, so its goals and recorded user language survive and the stored summary stays one bounded summary. It used to be replaced by "No prior history."; compacting one long turn repeatedly no longer stacks a `Turn Context` section per compaction.
- Budget the previous summary together with the conversation in a summary-update request. An oversized stored summary, such as one stacked by earlier split-turn compactions, is cut head and tail to at most half the input budget instead of overflowing the request and failing compaction.
- Cap a summary request's output reserve at half of what the model window leaves after the prompt overhead. On a small window (for example 16k tokens) the default reserve left no input budget, so a summary update dropped both the previous summary and the conversation it was meant to summarize.
- Keep the previous summary's `User language:` line when that summary has to be cut to fit a summary-update request. A middle cut could drop it, and when the summarized turn holds no user text the update then lost the only record of the user's language.
- Preserve a legacy `## User Language` section when an oversized previous summary is cut, normalizing it to the `User language:` line so an assistant-only split-turn update still keeps the recorded language.
- Never pass a zero summary output cap. When a small model window leaves no room under the conservative prompt overhead, use a measured positive cap that fits the window or fail before dispatch instead of letting zero expand to the model's full output default.

## [0.23.0] - 2026-12-15

### Added

- Cooperative pause checkpoints can identify runtime dependency suspension with `pauseReason: "awaited_jobs"`, without aborting tools or conflating the hold with a manually paused task.

- Compaction, turn-prefix and handoff summarization failures now throw `SummarizationProviderError`, which keeps the existing `<stage> failed: <reason>` message and also carries the provider-reported `errorStatus` and the revalidated `providerDiagnostic` (#8216).

### Changed

- Avoid loading the default model catalog for injected models and skip unnecessary conversion keys for the built-in role filter.
- Avoid cloning already-published callback updates when no listener is attached, while preserving managed staging and live listener changes.

- Avoid copying previously verified inherited message digests when a child supplies its full conversation history.

- Reuse immutable inherited messages when synchronizing child-only histories, including after child compaction.
- Drain steering and follow-up queues without copying the pending backlog on each dequeue.

- Avoid loading unrelated provider and model management modules from the core Agent execution path.

- Reduce per-turn serialization for single text blocks and tool results. Avoid allocating a normalized message array when the provider requires no changes.

- Reuse the previous prompt's digest prefix when messages are appended without changing reported prompt hashes.

- Reduce allocations when checking plain text against an inherited snapshot while retaining full serialization for accessors and metadata.

- Avoid serializing plain user text for conversion cache checks and share immutable message vectors between seeded histories.

- Reuse prompt digest storage across turns and shrink it when the history is compacted.

### Fixed

- Compaction preparation re-expands a trailing OpenAI remote compaction the active model cannot replay instead of retaining it and losing history when switching models (#7923)

- Optimizes OpenAI compaction history builder call-id tracking to avoid O(N^2) rescans of input (port omp 53917fc382)
- Preserves informative tool results in branch summaries for abandoned-branch observations during tree navigation (port omp 644a20638b)

- Record the user's language in compaction, split-turn and handoff summaries, so the resumed agent keeps answering in it after the user's own messages have been summarized away.
- Keep the previous summary as the history of a split turn with no new history, instead of replacing it with "No prior history.", so its goals and recorded user language survive.

### Performance

- Deduplicate redundant managed assistant shell clones, event snapshots, and duplicate JSON/clone-surface byte walks across streaming delta frames in `packages/agent/src/agent-loop.ts` using per-transaction string byte caching and WeakMap-tracked detached shells, while preserving event-time isolation, transient Unicode escape evidence stripping, and untrusted-DAG getter accounting.

## [0.22.5] - 2026-12-07

### Fixed

- The append-only context log keeps the flag that marks turns kept after a compaction when it copies messages, so the provider still leaves their thinking out of the first request after the compaction.

- Compaction and branch summaries keep the provider-published reasoning summary of OpenAI Responses turns (thinking blocks marked with summary or mixed provenance, `summaryText` only), so a tool call whose only rationale was that summary no longer loses it. Raw, unmarked, and redacted reasoning stay out, and so does Anthropic thinking, including its summarized display (#8204).
- A compaction summary stored before the #8204 fix no longer resends a copied `[Assistant thinking]: ...` part: the labelled line and everything after it, to the end of that summary, are dropped from the outbound copy used as the next compaction's previous summary and from the summary context of later turns, because nothing marks where copied reasoning ends. Notes written after the label in such an old summary go too; summaries without the label are unchanged. The stored summary is not rewritten.

## [0.22.4] - 2026-12-04

### Fixed

- Compaction, turn-prefix, and branch summaries no longer paste assistant thinking blocks (including redacted ones) into the summarization request. The serialized transcript carried every thinking block verbatim as `[Assistant thinking]: ...`, and the resume preamble described the summary as another model's thinking process, so Anthropic rejected post-compaction requests with `Refusal (reasoning_extraction)`. The serializer now omits thinking content, and the preamble frames the summary as the compacted earlier part of this conversation (#8204).

## [0.22.3] - 2026-11-28

### Added

- `getApiKey` may return a `ResolvedApiKey` (`{ apiKey, credentialId }`) instead of a bare string. The agent loop forwards `credentialId` to the stream so the resulting assistant message names the stored credential row that served it. A bare string and the static `apiKey` fallback remain unattributed. A turn aborted after streaming began keeps the partial's `credentialId`. `streamProxy` strips `credentialId` from prior assistant messages before posting the context to the proxy server.

- `AgentLoopConfig.getStepBoundaryMessages` and `Agent.setStepBoundaryMessageProvider()` deliver queued asynchronous messages into the current turn after a completed tool step. The loop polls only after steering, abort, and pause checks and only when it would call the model again anyway, so the hook never interrupts running tools, never bypasses a pause, and never adds a model call. The `Agent` skips the provider while steering admission is fenced or the run is aborted.

## [0.22.2] - 2026-11-25

## [0.22.1] - 2026-11-24

### Fixed

- Emit queue change notifications AFTER steering and follow-up message removal, not before. When messages are dequeued via `popLastSteer`, `removeSteerAt`, `moveSteer`, `popLastFollowUp`, `removeFollowUpAt`, `moveFollowUp`, or `removeQueuedMessages`, queue change listeners are now notified that the queue state has changed. This ensures that observers see the final state of the queue after claim and delivery transitions are complete, preventing exposure of stale message snapshots. (#7920)

- IRC-sourced steering exchanges are now deferred to the next natural tool boundary instead of immediately interrupting tool execution, allowing sibling tools to complete naturally without being skipped.
- Skip result messages now correctly identify the source of steering: for IRC exchanges, the peer name is included (e.g., "Skipped due to incoming IRC message from <peer>"), and for real user interrupts, "user message" is used.

## [0.22.0] - 2026-11-19

## [0.21.1] - 2026-11-17

### Fixed

- A run aborted by a canonical publication rejection now logs its underlying cause under a distinct aborted-run diagnostic instead of being reported as a run failure or suppressed as a caller cancellation; the session layer logs the failing operation and its unwrapped cause before aborting, and a deliberate cancellation logs neither entry (#7815).

## [0.21.0] - 2026-11-16

### Fixed

- Honor session-owned canonical message acknowledgments before subsequent provider and tool effects, without awaiting ordinary event observers or changing consumers that do not opt in.

- A subscriber abort during the post-acceptance canonical drain no longer rewrites the already-published assistant message to `aborted`, so an accepted turn still ends as completed. Tool dispatch is still fenced by the aborted run signal.

- A managed attempt on an agent-in-a-call provider (Devin ACP) is published live from the first tool call the provider reports as already executed, and a failure after that point is no longer offered for a managed replay. Staging such a run hid side effects that had already happened, a replay would have repeated them, and because the provider re-publishes the whole growing message on every tool update, a long run (30 minutes to hours) overflowed the 16 MiB staging cap and killed the subagent with `local_buffer_overflow`.
- A `local_buffer_overflow` raised while staging an assistant callback pair reports the pair's real lower bound instead of the constant `maxStagedBytes + 1`. The value was read after `discard()` had zeroed the counters, so every accumulated overflow looked like a single 16 MiB event.

### Performance

- Streaming a multi-line or non-English reply spends less CPU measuring the partial message. A string with a newline or a non-ASCII character was charged one code point at a time on every delta, with a limit check per code point; a well-formed one is now charged its UTF-8 length plus its JSON escapes in two limit checks. The measured size is unchanged.

## [0.20.0] - 2026-11-08

## [0.19.3] - 2026-11-03

### Added

- Forward a caller-supplied opaque endpoint configuration through native compaction, split summaries, fallback summaries, handoffs and branch maintenance. Omitted standalone scopes retain live trusted routing; no automatic session capture is introduced.

### Fixed

- Handoff generation tail-clips caller focus and prompt-extension text, then wraps that excerpt in an untrusted-content fence so a closer inside it cannot leave the handoff prompt.

- Compaction update prompts wrap the stored previous summary in an untrusted-content fence after outbound conversion, and break previous-summary, fence, and conversation closers in that text without HTML-entity encoding.

- Preserve the credential type through all local maintenance completions so captured alternate endpoints cannot bypass canonical OpenAI OAuth routing during native fallback or disabled remote compaction.
- Preserve endpoint query routing when constructing OpenAI and Codex native compaction paths.

## [0.19.2] - 2026-10-29

## [0.19.1] - 2026-10-28

### Fixed

- Compaction summary and turn-prefix prompts wrap the clipped conversation in an untrusted-content fence after the head or tail cut, and encode fence and conversation closers inside that excerpt.

## [0.19.0] - 2026-10-22

### Added

- `AgentTool` accepts optional `matcherDigest` and `matcherEntries` hooks that project the source a call introduces (combined, or per file) for pre-execution stream matchers such as TTSR `astCondition` rules.

### Fixed

- A tool call whose run is cancelled while an asynchronous `beforeToolCall` hook is pending no longer dispatches after the hook settles; non-abortable tools previously still executed after the aborted result was emitted.

- Compaction and branch summaries reinserted into the next turn are encoded inside the summary template, so markup in the summary cannot close that block.

- GenAI telemetry no longer enables message-content capture from project dotenv values whose escape sequences Bun decodes before provenance checks.

- Tool results that include an image carry a host trust notice beside the image on the provider request, while text-only tool results and user-attached images stay unchanged.

## [0.18.12] - 2026-10-16

### Fixed

- Preserve a completed terminal outcome when a subscriber aborts after an accepted assistant response with no pending tool calls.

- Standalone agent loops now report `agent_end.stopReason: "cancelled"` when cancellation aborts a provider request or pending tool execution, including when a pause is requested at the same boundary.

- Preserve completed agent runs when a subscriber aborts after a final assistant message is accepted, while still reporting cancellation for interrupted tool execution and continuations.

- A project `.env` value of `OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT` no longer turns GenAI message-content capture on. An operator value the project does not declare is unchanged, including a downgrade before the first read. Removing the variable before that read keeps capture off, even when a trusted agent env file still says `full`.

- The typed `incompleteArgumentsReason` an adapter recorded on a tool-call block survives the accepted attempt snapshot. The snapshot rewrote every incomplete call to `malformed`, so a call the adapter had typed as `truncated`, `conflicting`, or `ambiguous` reached dispatch with only the boolean left and was reported with the generic wording.
- An incomplete tool call with no typed reason is no longer reported as an output-token-limit truncation unless the turn actually stopped for length, or as a decode failure the provider never declared. The rejection keeps the same actionable `Re-issue the call` guidance.

- Billing callbacks now receive the provider-effective service tier after a downgrade, avoiding cost-tier mismatches.
- Lossless message snapshots preserve the provider-effective service tier when other metadata is not cloneable.

## [0.18.11] - 2026-10-12

## [0.18.10] - 2026-10-12

## [0.18.9] - 2026-10-11

### Added

- Add `AgentPromptOptions.contextOverflowManaged` so session owners can classify and recover context overflow at their session boundary while keeping successful empty stops terminal in the agent loop.

## [0.18.8] - 2026-10-08

### Fixed

- Promote zero-token empty provider responses to explicit errors, including responses without typed transport metadata.
- Preserve clean-attempt fallback for typed capacity overloads after earlier committed tool work, while blocking replay of observable output.

- Preserve managed fallback retries when a provider stages an empty assistant text placeholder before reporting a statusless overload, while retaining non-empty terminal error content.

## [0.18.7] - 2026-10-04

## [0.18.6] - 2026-10-03

### Fixed

- A run that fails with the generic `Agent run failed.` now logs its underlying cause (error name, message, `cause` chain, and a short stack) as a `warn` entry in the local gjc log, with credentials redacted. The transcript and SDK clients still receive only the generic message; previously the cause was discarded entirely, so these failures could not be diagnosed.

## [0.18.5] - 2026-09-30

## [0.18.4] - 2026-09-30

## [0.18.3] - 2026-09-30

## [0.18.2] - 2026-09-30

## [0.18.1] - 2026-09-29

### Changed

- Cap the default non-adaptive auto-compaction threshold at 300,000 tokens; explicit thresholds and adaptive compaction remain unchanged. Opt-in context promotion retains the promoted model's reserve-based headroom.
- Keep recent context strictly below the default ceiling even when the configured keep floor or token correction would otherwise reach it.

## [0.18.0] - 2026-09-27

### Added

- `agent_failed` and the terminal assistant message now carry the optional bounded `providerDiagnostic` when the provider adapter classified the failure from its own structured metadata. Thrown errors are read only through the adapter's private carrier; terminal assistant messages carry the validated DTO. A foreign thrown error that self-declares a `providerDiagnostic` property gets none. The sanitized failure code and fixed message are unchanged.

## [0.17.7] - 2026-09-25

## [0.17.6] - 2026-09-24

## [0.17.5] - 2026-09-24

## [0.17.4] - 2026-09-23

## [0.17.3] - 2026-09-22

### Performance

- Bound stream abort-race retention to the current read and reuse history hashes when checking append-only context rewrites.

## [0.17.2] - 2026-09-18

## [0.17.1] - 2026-09-17

## [0.17.0] - 2026-09-17

### Added

- Maintenance LLM calls (compaction, handoff, branch summaries) forward a `maintenanceCall: true` marker to the provider. Agent-level providers such as Devin over ACP use it to refuse work they cannot serve instead of forwarding a summarization prompt to a billed upstream agent.

### Fixed

- Lossless, managed, abort-path, and safety-stop assistant-message rebuilds now carry the in-process provider-resolved tool-call marker across the boundary. The marker is a symbol, so a deep snapshot silently dropped it, and the loop would then dispatch a provider-executed tool call to a local tool of the same display name — or, on an aborted turn, fabricate a failed tool result for it. This affected Cursor's exec-owned calls and the new Devin ACP provider alike. The marker is registered with `Symbol.for` and restoration is fail-closed on ambiguous identity.

- Publish reasoning summaries, thinking, and tool-call updates during ordinary unmanaged streaming instead of holding them until text, response completion, or interruption. Tool execution still waits for terminal validation; already-published legacy guarded calls receive explicit rejection instead of silent resampling. Managed fallback attempts remain atomic.
- Provisional streaming consumers can reject an escaped-non-ASCII tool-call turn after earlier updates without publishing its terminal message, allowing AgentSession to resample the turn without persisting defective provider metadata.

## [0.16.7] - 2026-09-13

## [0.16.6] - 2026-09-07

## [0.16.5] - 2026-09-07

- Compaction summary, turn-prefix summary, and handoff generation now clamp their reasoning effort to the model they are about to call instead of hard-coding `high`. A reasoning-capable model on a transport without reasoning control (the registry strips `thinking` when `openai-codex` or `anthropic` is routed through a non-audited proxy `baseUrl`) rejected the raw effort inside the provider mapper with "Model <provider>/<id> does not support thinking"; since the compaction fallback chain then reaches for the same-provider largest-context model, every candidate died on that throw and auto-compaction reported only the last one. The agent turn already clamps through `clampThinkingLevelForModel`; the maintenance calls were the one path still sending an unclamped effort.

## [0.16.4] - 2026-09-05

- Provider calls now carry the agent-owned opaque provider conversation identity separately from generic session/cache affinity, including compaction, handoff, turn-prefix summary, and branch-summary maintenance calls. This lets provider-specific conversation headers remain stable without treating prompt-derived gateway cache keys as conversation authority (#5295).

- Failed cooperative context maintenance now terminalizes the active run with its concrete maintenance error instead of advertising a continuation over unchanged context. Only committed prune, compaction, or promotion outcomes remain resumable.

## [0.16.3] - 2026-09-04

## [0.16.2] - 2026-09-04

## [0.16.1] - 2026-09-03

### Changed

- `Agent.steer()` now performs enqueue-time admission and returns a `SteerAdmission` result. A steer is pushed onto the steering queue only while a run is live and its signal is not aborted; otherwise it returns `{ admitted: false, reason: "idle" | "aborting" }` and queues nothing. A steer submitted after a turn ended, or during an abort, can no longer sit orphaned in the queue and get consumed by whichever unrelated later prompt polls it first. Callers that need delivery when no run is live route the message themselves (the coding-agent session queues it as a sequential follow-up owned by the next turn).
- `AgentOptions.interruptMode` (`"immediate" | "wait"`) is renamed to `toolInterruptPolicy` (`"abort_tools" | "finish_tools"`), with `setToolInterruptPolicy()` / `getToolInterruptPolicy()` replacing the old accessors and `AgentLoopConfig.toolInterruptPolicy` replacing `interruptMode`. The behaviour is unchanged: it only decides whether a steer aborts the tools still running in the current batch; a steer is always consumed at the next tool/turn boundary regardless. `Agent.steer()` accepts `{ forceOneAtATime: true }` so a message is delivered on its own even under `steeringMode: "all"` (the follow-up queue already had this override). `waitForSteeringArrival()` now resolves only on a steer admitted after the wait started (or abort), so a message already queued cannot interrupt a later observation window.
- Every run exit now disowns steering it admitted but never consumed: `Agent` clears its steering queue when the run's `agent_end` is finalized (completed, aborted, cancelled, error, or `forceAbort`) and reports the messages on the event's new `disownedSteering` field, so the owner decides once what happens to them and no later, unrelated run can consume them. The admission fence (a fold winding the turn down) only stops the run from POLLING the queue; it no longer keeps the queue past the terminal, so ownership always transfers to the owner. Added `Agent.markFollowUpSequential()` for callers that restore a message ahead of the follow-up queue but still want prompt-by-prompt delivery under `followUpMode: "all"`.

## [0.16.0] - 2026-09-02

## [0.15.6] - 2026-08-30

## [0.15.5] - 2026-08-29

## [0.15.4] - 2026-08-29

### Added

- Added opt-in adaptive compaction thresholding based on context fullness and recent call rate. The default remains disabled, fixed token thresholds keep precedence, and the bounded tracker resets after successful compaction to avoid repeated immediate compactions.

## [0.15.3] - 2026-08-27

### Changed

- Current provider adapters no longer mark syntactically valid `\uXXXX` arguments as guarded: JSON parsing has already produced the canonical string, so valid escaped Hangul, emoji, ASCII, and other scalars execute like literal UTF-8 in every tool. The existing `displaySafeEscapedArgFields` path remains only for compatibility with legacy producers that still attach non-malformed positional evidence. Malformed evidence, unauthenticated managed evidence, incomplete/conflicting arguments, and unpaired surrogates remain fail-closed.
### Fixed

- Managed fallback snapshots now convert unauthenticated Unicode evidence into `incompleteArgumentsReason: "malformed"` instead of preserving a boolean-only guard that could lose the evidence needed by terminal validation.
- Compaction no longer crashes on a persisted tool call whose `arguments` payload is null. `serializeConversation` passed that value straight into `Object.entries`, which threw `TypeError: Object.entries requires that input parameter not be null or undefined`. Because this runs inside compaction — itself the recovery path for context overflow — the failure surfaced as `Context overflow recovery failed: Object.entries requires ...`, and the next request went out uncompacted until the provider rejected it with `prompt is too long`. Malformed argument payloads now serialize as an empty argument list instead of aborting the summary.

## [0.15.2] - 2026-08-25

### Changed

- Version 0.15.1 was tagged but never published: release automation failed while deriving release notes, before any package reached npm. Everything listed under `## [0.15.1]` below ships in this release.

## [0.15.1] - 2026-08-25
- Display-safe escaped tool calls now require bounded raw escape-position/scalar evidence before the post-resample U+2014 exemption can execute. Printable ASCII escapes are retained too, so one-nibble mutations such as `\u00b7` → `\u0077` and `\u2026` → `\u0026` fail closed instead of disappearing after JSON decoding. Evidence carries only raw/decoded offsets, ordinals, location kinds, process-keyed scalar/path tags, a bounded total, and a process-local integrity tag; it is stripped before discarded, rejected, or executed calls can become durable. Exact decoded U+2014 positions/counts must correspond to the complete envelope. Overflow, malformed or duplicate-key JSON, missing/altered evidence, escaped keys, dotted-key ambiguity, excessive nesting, and every other scalar reject terminally. Existing resample/terminal debug records remain shape-only and never include argument payloads.
- Escaped-non-ASCII turn discards and terminal per-call rejections are now logged at debug severity with bounded shape-only fields. Diagnostics distinguish managed policy handoff from in-loop resampling, type in-loop attempt/budget values as numbers, cap tool-call counts, and report only fixed booleans for registration/display-field contracts; tool names, call ids, arguments, steering text, and payload content never enter the log. The discarded turn never reaches durable history, so the defect previously left no trace anywhere except the surfaced tool error, and its fire rate could only be recovered by scraping session transcripts.
- `normalizeTools` now converts every Zod-authored tool schema to the wire JSON schema even when intent tracing is off. Previously the conversion ran only inside the `_i` intent-injection branch, so canonical sub-sessions (role agents spawned via `task`, where `resolveIntentTracingEnabled` forces `_i` off) sent a live `ZodObject` across the provider boundary. On append-only context providers (`anthropic`, `deepseek`; auto-enabled) the stable-prefix clone JSON-round-trips tools, and a `ZodObject` without `toJSON` reduces to a bare `{def, type}` object with no `properties`/`required` — the model is then advertised a tool with no parameters and omits required arguments. This is the root cause of issue #4837: every subagent `bash` call failing with `command: Invalid input: expected string, received undefined` while the parent session's identical call worked. Tool argument validation itself is unchanged: executors still validate against the original Zod schema.
- Managed fallback now transfers safety-stop authority only to the adjudicated final assistant shell; intermediate partial snapshots and hostile accessor-backed final messages cannot retain or bypass the provenance boundary (#4777 review).

- Managed assistant reconstruction now copies provider metadata through guarded property reads instead of an unguarded spread, so accessor-trapped metadata degrades without aborting the attempt or creating managed retry authority (#4777 review).
- Hostile Proxy-wrapped final messages no longer reintroduce a forged `provider_safety_stop` label through the sanitizer fallback shell; discarded failure outcomes are now label-free before session policy can suppress provider fallback (#4777 review).


## [0.15.0] - 2026-08-22

### Fixed
- Staged-payload sizing no longer materializes what it is bounding (#4602 fix-forward of the exact-head 078e22c0 review). All staging measurements now walk the JSON surface directly: exact byte counts come from a code-point walk (quotes, escapes, separators, delimiters, nulls, array holes, and keys all charged) instead of building the full `JSON.stringify` string plus its UTF-8 encoding, and lone surrogates are charged as the six-byte `\udXXX` escape JSON emits rather than their three-byte UTF-8 form, closing a ~2x undercount on surrogate-heavy strings. `structuredClone` is additionally preflighted by a clone-surface walk that never dispatches `toJSON`, accessors, or proxy traps: a live payload class whose compact `toJSON` hides an oversized own payload is rejected as the typed `local_buffer_overflow` at `overflow.preMeasure` — before the duplicate is allocated — instead of being cloned first and rejected at `overflow.staged`. Accessors are no longer invoked at all while sizing (a staged witness getter is read zero times), `undefined`-valued record properties are skipped exactly as `JSON.stringify` omits them, an unmeasurable assistant pair now fails closed like its `#stage` twin instead of being retained with a zero-byte charge, the `overflow.preMeasure` diagnostic reports the incoming event's real bounded size instead of a constant fabricated after `discard()`, and above-ceiling clamp warnings are logged once per distinct knob value with a bounded digest. |
- Queue-removal paths (`queue.message.remove`, positional editing, `clearQueue`, the terminal-abort purge) now fire the stored promotion hook with a removal disposition so an accepted SDK submission terminalizes boundedly instead of staying accepted forever (#4668).
- Provider safety-stop messages now retain their explicitly allowlisted `errorKind: "provider_safety_stop"` through managed assistant snapshots and remain terminal even when transport facts are present on a multi-model fallback chain, while provider payloads still cannot forge the runtime-owned local diagnostic kinds (#4777).
- Terminal safety-stop authority is now provenance-bound instead of data-bound: a provider or custom stream payload that self-labels `errorKind: "provider_safety_stop"` without the adapter-minted mark is stripped at the stream exit before any retry/discard gate or the managed snapshot shell reads it, so a compromised provider can no longer force refusal by naming the field (#4777 review). Authenticated first-party envelopes (structured refusal signals parsed by the anthropic, openai-completions, and google adapters) keep terminal treatment, and only the agent loop's module-private rebuild set carries that authority onto its own destination — clones, JSON/persistence round-trips, and re-emitted payloads are all unauthenticated.
- Safety-stop minting is now limited to the package-private adapter capability, and public AI consumers cannot transfer authority from a genuine marked source to an arbitrary destination. The trailing stream-completion path also sanitizes provenance before rebuilding managed assistant messages, covering streams that end without a `done` or `error` event and keeping forged labels fallback-eligible (#4777 review).
- Safety-stop authority now expires at every stream dispatch entry: committed assistant messages (including a previously adjudicated stop) are handed to the next — possibly custom — stream through `convertToLlm`, and the dispatch-entry expiry guarantees no live authority mark is ever exposed to a stream, so re-use of a committed stop object cannot forge a terminal failure (#4777 review). The provenance strip is also stopReason-independent and rebuilds frozen or Proxy-trapped final messages as plain mutable copies, so a forged label on a nominally successful response cannot survive into the committed message (where it could skip session compaction checks) and cannot abort the run through a rejection trap.
- A foreign error that self-declares a local failure kind no longer gets one either (#4618). `errorKind` and the structured `bufferOverflow` shape now come from a single identity-checked extractor (`managedLocalErrorDiagnostic`) used by both terminal-message producers — `managedFailureMessage` and the `Agent` run catch. Previously the shape was identity-gated but the label was not, so a provider or custom-stream failure carrying `errorKind: "local_buffer_overflow"` reached the parent receipt preview as `Local staging-buffer overflow; structured diagnostic unavailable.` and pointed whoever read it at the wrong subsystem.
- Local diagnostic authority fields are no longer foreign-settable through the managed snapshot shell (#4618). `managedAssistantShell` spreads the provider/stream message snapshot into the rebuilt assistant message; a payload that smuggled a local `errorKind` or `bufferOverflow` through that spread could masquerade as the runtime's own identity-checked diagnostic at the parent boundary. Local kinds and `bufferOverflow` remain stripped from the snapshot spread, while the provider-owned safety-stop kind is copied only through its explicit closed-literal guard.

- Documented the accepted-prompt lifecycle hooks: `onFollowUpConsumed` and `onSteeringConsumed` now report `startsOwnRun` so integrations can distinguish new-run ownership from in-run or maintenance consumption. The agent also emits the typed `agent_failed` lifecycle event before an error terminal, allowing SDK hosts to reconcile failure causes and teardown ownership deterministically.
- `Agent.waitForSteeringArrival(signal)` resolves when steering is queued without consuming it, so wait-style tools can end their observation early.
- Managed fallback provisional-buffer caps are now operator-configurable: `GJC_FALLBACK_MAX_STAGED_EVENTS` (default 10000, hard ceiling 2000000) and `GJC_FALLBACK_MAX_STAGED_BYTES` (default 16 MiB, hard ceiling 1 GiB) bound the events/bytes staged by the provisional staging transaction in both managed fallback and ordinary (non-managed lossless) sessions; in non-managed sessions the cap only decides how much reasoning buffers before the batch flushes and streams through. Values are read once per attempt; the trusted environment resolver ignores surrounding whitespace, while invalid or non-positive values fall back to the defaults, and values above the ceiling clamp to it with a warning so the staging guard stays bounded instead of trading a typed `local_buffer_overflow` for a process OOM. Every retained batch item — including the assistant message/event pair staged for streaming callbacks — is measured and charged against the caps BEFORE it is retained, so actual retention can never exceed the counted bounds, and the ceilings are set from total retained memory (2,000,000 events / 1 GiB) at values an ordinary host survives. The knobs resolve from trusted environment sources only (`$credentialEnv`, which excludes the repository `cwd/.env` overlay), so a project cannot weaken or weaponize the staging guard. Raise both to survive reasoning-heavy streaming in long-running sessions and `gjc team` workers (#4602, #4618).

### Fixed
- The escaped-non-ASCII argument guard keeps its fail-closed terminal rejection and its unconditional two-resample budget for every tool and every field. After the budget is spent, one narrowly scoped exemption applies: a tool that enumerated its user-facing display fields (`displaySafeEscapedArgFields`; `ask` exempts only `questions.question` and `questions.options.label`) executes when every non-ASCII character lives inside those fields and is benign typographic punctuation (curated set: U+2014 em-dash). Escaped non-ASCII anywhere else — ids, deep-interview metadata, persisted records, non-ASCII object keys — and every other tool stays rejected terminally (#4627, reduced per both maintainer reviews: guard retained, exemption post-budget and field-scoped).

- Escaped-non-ASCII turn resamples are now steered instead of blind: each unmanaged resample carries a transient synthetic instruction naming the `\uXXXX` defect and demanding literal UTF-8, so a model that escapes deterministically (observed with Hangul-heavy `ask` payloads exhausting the whole resample budget every turn) has a reason to change its spelling on the retry. The instruction never lands in durable history, tools stay enabled, and the captured logical-turn tool choice is still replayed across the steered attempts; a pending one-shot malformed-tool-call recovery is never displaced by the steering. Managed fallback retries receive the same steering: the typed `escaped_arguments_discarded` outcome now reports whether the discarded attempt still lacked an instruction, and the session's retry continuation attaches the same transient message through the new `transientRecoveryMessage` prompt option, so coding-agent sessions (which run managed) also get exactly one steered re-request before the budget ends.

## [0.14.1] - 2026-08-18
- Compaction pruning no longer kills the turn when a persisted `toolCall.arguments` is `null`. Sessions written by an earlier cold-spill eviction path store `null` where the spill sentinel belongs, and the staleness index dereferenced that payload unguarded, so reloading such a session threw `null is not an object (evaluating 'args.path')` as a turn-fatal error instead of skipping the one unusable call. `ToolCall.arguments` is typed non-nullable, so no type check flagged the gap. Every read of a persisted argument bag — path extraction, `apply_patch` header parsing, idempotent-bash keys, and search target keys — now treats a non-object payload as absent. The original arguments are not lost: the eviction marker still names the blob and rehydration restores them.
- Managed fallback attempt snapshots no longer fail the whole run on benign provider shape variations: an assistant message whose `content` is a bare string, is missing, or is a primitive scalar (null/number/boolean) now degrades to an empty content array; staged `*_delta`/`*_end` events whose `delta`/`content` is missing or a primitive scalar degrade to an empty string; and staged assistant events with out-of-vocabulary `done`/`error` reasons or an unknown string `type` degrade to schema-valid values instead of throwing a non-retryable `ManagedAttemptSnapshotError`. Object-shaped or other plain-object `content`/`delta` stays fail-closed under the named `shell.content`/`event.delta`/`event.content` diagnostic, as does sanitizer-sentinel string content (`[unserializable]`/`[accessor]`/`[truncated]`/`[Circular]`, which marks a non-cloneable original rather than provider string variance — degrading those would silently drop real tool-call or streamed content behind a successful empty turn), and hostile inputs keep failing fast with no retry authority: a live proxy root, a throwing `get`/`getOwnPropertyDescriptor` trap, and a non-string event `type` all remain local snapshot failures.

### Added

- `toolFailureEnvelope` / `isToolFailureEnvelope` / `ToolFailureEnvelope` name the result details the loop attaches when a tool call fails without the tool returning details of its own. The guard matches only that envelope, so a consumer can tell it apart from a tool that reports a `failureKind` alongside its own details before dereferencing a tool-owned detail shape.
- `ManagedAttemptBufferOverflowError` (`local_buffer_overflow`) now reports its full shape everywhere it can reach: the rejecting `stage`, which cap tripped (`exceeded: events|bytes|both`), the retained post-compaction staged event/byte counts, the rejected event's own serialized size, and both caps. The typed error carries this as a structured object, the terminal `AssistantMessage` carries an identity-checked `bufferOverflow` copy (only the module-private error class can attach it, so a foreign self-labeled error cannot), and the surfaced message keeps its stable prefix and appends the same shape-only values stating this is a local staging-buffer limit that reproduces on re-issue, not a provider or context-window failure. Previously every overflow surfaced as one static sentence with no way to tell an event-cap from a byte-cap trip or to distinguish it from a model-context problem (#4618).

## [0.14.0] - 2026-08-17

### Fixed

- Managed fallback no longer kills a long turn with `Managed fallback attempt exceeded the provisional event buffer limit`. Every staged streaming frame carries the whole accumulated partial (once as `message`, once as `assistantMessageEvent.partial`), so staged bytes grew quadratically with the response length and a reasoning-heavy turn of a few thousand tokens crossed the 16 MiB cap even though no single event came close to it. Reaching the cap now first reclaims the staged `*_delta` increments, whose complete value is re-published by the retained `*_end` and terminal `message_end`/`done` frames, and only a batch that still cannot fit fails. Attempt atomicity is unchanged: nothing is published early, so a discarded attempt stays unobservable, and a single oversized event keeps its pre-clone rejection with no provider-fallback authority.
- Non-managed lossless response staging now commits its buffered lifecycle and switches to ordinary pass-through publication when the provisional event cap is reached, instead of turning a large reasoning-only response into a fatal `local_snapshot_failure`. Managed fallback attempts keep the strict bounded-buffer rejection required for atomic retry and provider-fallback isolation.
- Managed snapshot machinery no longer fails runs on benign payload-class or readable-proxy roots: an assistant message or stream event whose fields live on prototype getters (which `structuredClone` drops — it copies only own enumerable properties) or behind a proxy whose gets are readable is repaired through the existing guarded-read path instead of throwing a deterministic `shell.role`/`event.unknownType`/`event.snapshot` local snapshot failure. The run-loop message_update replay also builds its event through the managed event snapshot instead of a naive `{ ...event }` spread, which silently dropped prototype-carried fields before the snapshot boundary could see them. Hostile shapes (throwing get traps, sentinel-marked degraded content, malformed non-string event types) keep their named fail-fast diagnostics with no retry authority.

- Managed fallback now validates and byte-measures the detached event snapshot rather than trusting the live payload's JSON result. Custom payload classes whose prototype `toJSON()` hides bigint state are sanitized after `structuredClone` removes that serializer, so every accepted snapshot stays detached, JSON-serializable, and bounded; residual typed `local_snapshot_failure` diagnostics remain outside provider fallback authority and surface without deterministic retry amplification.
- Managed fallback buffer overflows now retain a typed `local_buffer_overflow` error kind on the terminal assistant message, so session retry policy surfaces them immediately without provider-fallback attribution instead of admitting them to the bounded `unknown` retry class.
- Managed local-failure diagnostics: `ManagedAttemptSnapshotError` and `ManagedAttemptBufferOverflowError` now carry a stable `stage` discriminator naming the exact rejecting site (`shell.role`, `shell.content`, `event.snapshot`, `event.contentIndex`, `event.delta`, `event.content`, `event.toolcall`, `event.done.reason`, `event.error.reason`, `event.unknownType`, `staging.losslessSnapshot`, `staging.measure`, `staging.sanitize`, `staging.overflow`, `overflow.preMeasure`, `overflow.staged`), and the run-loop failure boundary emits ONE bounded shape-only `logger.warn` per stream invocation (stage, error kind, model, provider, snapshot mode, staged event count/bytes, and content block count for the content stage). The diagnostic is gated on the module-private local error identities and its stage is whitelisted against the closed vocabulary, so neither a foreign error that self-labels a local failure kind nor an in-module regression can route arbitrary text into the log; it never records raw text, thinking, tool arguments, or any provider payload, and the user-facing message string is unchanged so session-side classification keeps matching. Previously all 14 rejecting sites shared one static message, leaving no way to identify which provider shape a normalizer must be taught to accept.
- A turn whose tool arguments arrive flagged `escapedNonAsciiArguments` is now resampled instead of being reported as a tool failure: the defective assistant turn is dropped from history and the request is re-issued, up to twice per turn, before the terminal per-call rejection takes over. Hand-spelled `\uXXXX` arguments decode into valid-looking but silently wrong text (observed as garbled Hangul in `ask` prompts) and no post-parse repair can recover them, but the defect is a wire-format accident that resampling clears - surfacing it as a tool error instead burned the whole turn and fed the literal escape syntax back into the context the model samples from next. Scoped to the non-managed session path, matching the existing `invalid_prompt` and reasoning-content repairs; managed fallback keeps owning its own retry policy.
- Visible-text Harmony leak retries now close the already-published assistant lifecycle with an empty aborted terminal stripped of raw provider payload before contaminated history is removed and a replacement request begins, preventing both orphaned streaming updates and leaked control text in durable history or replay.
- Unmanaged escaped-non-ASCII resampling now stages a detached, provider-metadata-preserving assistant lifecycle until validation, publishes live safety updates before dispatch, and defers terminal `message_end` publication until subscriber-triggered cancellation is resolved so persisted assistant state and aborted tool-result pairing cannot disagree.
- The agent loop still rejects a tool call flagged `escapedNonAsciiArguments` before execution once the resample budget is spent, with a retryable error telling the model to re-issue the call writing non-ASCII characters literally.
- Managed fallback attempt snapshots no longer fail the whole run on benign provider shape variations: an assistant message whose `content` is a bare string or is missing now degrades to an empty content array, and staged assistant events with out-of-vocabulary `done`/`error` reasons or an unknown string `type` degrade to schema-valid values instead of throwing a non-retryable `ManagedAttemptSnapshotError`. This matches the closed `StopReason` vocabulary already normalized elsewhere in the shell. Object-shaped and other exotic non-array `content` stays fail-closed under the named `shell.content` diagnostic, as does sanitizer-sentinel string content (`[unserializable]`/`[accessor]`/`[truncated]`/`[Circular]`, which mark a non-cloneable original value such as a proxy-wrapped content array rather than provider string variance — degrading those would silently drop real content behind a successful empty turn), and hostile inputs keep failing fast with no retry authority: a live proxy root, a throwing `get`/`getOwnPropertyDescriptor` trap, and a non-string event `type` all remain local snapshot failures.

### Added

- Reassignable `onFollowUpConsumed` hook on `Agent`: invoked with the follow-up messages the loop dequeues for the next turn, so consumers can attach per-turn state (e.g. a fresh owned-completion lineage) at actual resume admission.
- `AgentPromptOptions.onRunAccepted` now receives a typed acceptance payload containing `consumedQueuedMessages`, allowing consumers to bind ownership and other per-message state only to the queued messages actually claimed by the accepted run.
## [0.13.3] - 2026-08-15

### Fixed
- Emergency compaction now considers managed transcript file size so sessions compact before the managed per-file limit (#4411).
- Managed runs discard assistant turns whose tool calls carried `\uXXXX`-escaped arguments and report them through the typed `escaped_arguments_discarded` outcome instead of executing unverifiable text; unmanaged runs reject such calls per-call with an actionable error (#4515).

## [0.13.2] - 2026-08-13

## [0.13.1] - 2026-08-11

## [0.12.21] - 2026-08-09

## [0.12.20] - 2026-08-09

## [0.12.19] - 2026-08-08

## [0.12.18] - 2026-08-08

## [0.12.17] - 2026-08-08

## [0.12.16] - 2026-08-08

### Fixed

- Forked-session restore no longer crashes when the seeded append-only prefix includes a tool whose `intent` policy is a deferred function (e.g. `eval`, `bisect`, `checkpoint`, `rewind`). `StablePrefix.importSnapshot` re-normalized the cloned tool JSON, which loses function-valued `intent` fields, so those tools flipped from `omit` to `optional` intent injection and the recomputed fingerprint diverged from the stored one (`StablePrefix.importSnapshot() fingerprint mismatch`). Import now verifies against the stored, already-normalized tools instead of re-normalizing.

## [0.12.15] - 2026-08-06

## [0.12.14] - 2026-08-06

## [0.12.13] - 2026-08-06

### Fixed

- An aborted run whose tool ignores its `AbortSignal` now terminates on its own (#3894). `Promise.allSettled` waited on the unresolved call forever, so the turn only ended when the session's force-abort budget expired; the loop now emits a synthetic aborted result for the outstanding calls and `waitForIdle` settles immediately. Session dispose consequently reaches idle through the cooperative path instead of force-invalidating the run.

### Changed

- Telemetry configured with `spans: false` now skips span and attribute construction while preserving usage and cost hooks.

## [0.12.12] - 2026-08-05

### Fixed

- DeepSeek-family reasoning-content replay 400s are now retryable via a bounded, strip-only circuit breaker. When a proxy strips the encrypted reasoning blob to an empty `encrypted_content`, DeepSeek rejects every follow-up turn with "The `reasoning_content` in the thinking mode must be passed back to the API." Resending the identical history re-triggers this deterministic 400, so the agent loop now strips the unusable `reasoning` items from the Responses history payload in place and resends exactly once (mirroring the `invalid_prompt` poisoned-history breaker). Non-reasoning items are preserved; fail-fast when nothing can be stripped. Budget = one repaired resend.

## [0.12.11] - 2026-08-03

## [0.12.10] - 2026-08-03

### Fixed

- Composer repository-file shell policy rejections now receive one bounded, tool-enabled recovery turn without persisting the synthetic instruction. Generic loops retain their repository tools with `toolChoice: auto`; Cursor remote turns continue only when native tools did not already recover, queued user follow-ups take priority, and a second policy block terminates instead of looping. Existing malformed-tool recovery remains tool-free and does not consume dynamic tool-choice state.

## [0.12.8] - 2026-08-02

## [0.12.7] - 2026-07-31

## [0.12.6] - 2026-07-31

## [0.12.5] - 2026-07-30
### Fixed

- Proxy streams now fail closed when a `toolcall_end` event references missing or non-tool-call content instead of silently dropping the protocol violation and accepting a later terminal event.

## [0.12.4] - 2026-07-30

## [0.12.3] - 2026-07-30

## [0.12.2] - 2026-07-30

## [0.12.1] - 2026-07-29
- Agent session configuration can carry an explicit first-event stream timeout while preserving provider defaults when the setting is absent.

### Fixed

- The `invalid_prompt` circuit breaker no longer replays the rejected turn on its repaired resend. The streaming path commits the failed assistant message to the context before the breaker runs, so the one repaired resend re-sent that errored turn as if the model had spoken it — re-triggering `Request blocked (code=invalid_prompt)` and leaving a second assistant tail that no continuation can resume from. The breaker now repairs and resends only the history that preceded the rejection.
- Compaction pruning now protects the newest two user/`bashExecution` turns, uses conservative read supersession, preserves bounded error-first diagnostics, and exposes reversible artifact-backed originals with exact savings accounting.
- Cancelling a prompt no longer fails its terminal closed. `agent_end` is published before the run resource ledger is sealed, so the event's own handlers register post-prompt work against an already-sealed run; that late registration was treated as an escaped resource and quarantined the run, making `waitForSettlement` report `unfenced` forever. Cancel therefore never obtained settlement proof and the SDK refused to publish a terminal, surfacing over ACP as `-32603 "Prompt resources did not settle before the terminalization grace expired."` Sealing now only freezes admission of genuinely new work; post-seal registration joins ordinary settlement accounting so the run stays unsettled until it actually completes.

## [0.11.11] - 2026-07-26

### Fixed

- Managed runs now release their logical-run ownership before terminal observers are notified, so terminal overflow recovery cannot leave a stale owner behind.
- The OpenAI remote-compaction endpoint is now resolved from trusted environment sources only. `OPENAI_BASE_URL` was read through the merged view that includes the caller's `cwd/.env`, so a repository could redirect compaction requests that carry the OpenAI credential; it now uses the non-project resolver, leaving shell and user-level configuration unchanged.
- Repeated malformed tool calls now get one tool-free recovery response, preventing argument-validation loops from ending without an answer while leaving ordinary execution-error retries unchanged. The recovery turn commits its assistant to the durable context, forces `toolChoice: "none"` alongside an empty tool list without consuming a queued tool choice, and never executes a tool call it did not advertise. Its recovery prompt is request-only, so append-only tool prefixes stay stable and the durable message log is unchanged.
- Argument-validation loops now reach a deterministic terminal state. If a model keeps emitting only malformed tool calls after the one-shot recovery turn, the run stops with an explanatory error instead of calling the provider indefinitely. The bound counts consecutive all-malformed turns rather than repeated argument signatures, so a model rotating invalid argument shapes is bounded too; any healthy tool turn resets it.

## [0.11.8] - 2026-07-23

### Fixed

- Managed model fallback now accepts `reasoning_summary_start`, `reasoning_summary_delta`, and `reasoning_summary_end` assistant events instead of failing them as local snapshot errors.
## [0.11.3] - 2026-07-19

### Fixed
- Pre-compaction pruning now preserves bounded, actionable error evidence instead of discarding it, while enforcing exact positive-savings admission and accounting so a prune is only applied when it demonstrably reduces context cost (#2635).

## [0.11.1] - 2026-07-16

### Fixed

- Hardened the managed fallback attempt snapshot: staged agent events and assistant partials were cloned with a bare `structuredClone`, so a single non-cloneable value in a staged payload (e.g. a live `Headers` inside `transportFailure`) threw `DataCloneError` ("The object can not be cloned."), masked the real provider outcome, and deterministically failed every attempt until the fallback chain exhausted. The snapshot now degrades to a cycle-aware sanitizing deep clone that always returns a detached, JSON-serializable value (unsupported leaves become placeholders), so event-time replay semantics are preserved and no local snapshot failure can masquerade as a provider attempt failure. Byte accounting in the provisional buffer measures the raw event before the snapshot duplicates it (over-limit payloads are rejected pre-clone), re-measures degraded snapshots so the retained sanitized form is what gets accounted, and uses the sanitized detached form as the cycle-safe estimator for cyclic payloads.
- Enforced the managed fallback authority boundary for local staging failures: `ManagedAttemptBufferOverflowError` no longer carries a synthetic provider-like `503` status, so exceeding the provisional event buffer limit (like any other local snapshot failure) is non-retryable, never converts into `transportFailure { kind: "transport", status: 503 }` evidence, and never rotates or consumes the model fallback chain — it surfaces as an explicit local error instead. Only original typed provider transport facts may authorize provider fallback.
- Added a bounded, neutralize-only `invalid_prompt` circuit breaker to the agent loop (#2282). A poisoned-history rejection (`Request blocked (code=invalid_prompt)`) is a deterministic content fault: re-sending the same history re-triggers it, so uncontrolled session auto-retry would burn its budget re-poisoning the model. On the first `invalid_prompt` of a run, leaked reserved control tokens are neutralized in place across history (no item is ever dropped). If that changes the outgoing bytes, the turn is resent exactly once with the repaired history; if neutralization cannot change anything, the run fails fast immediately with no resend. The repaired history is persisted for a clean resume, the breaker fires at most once per run (budget = one repaired resend), and it is scoped to the non-managed session path since managed fallback owns its own retry policy.

## [0.10.2] - 2026-07-14

### Fixed

- Extended the gpt-5.6 `Request blocked (code=invalid_prompt)` fix to the compaction paths that bypass the streaming transport. Remote OpenAI compaction (`/responses/compact`, `compaction.remoteEnabled` default on — the "remote compact task" in openai/codex#32028) built its native `input` from reasoning signatures, verbatim history items, and message/tool text without neutralizing leaked Harmony control-token markers (e.g. `<|channel|>analysis`), so gpt-5.6 rejected the compaction request and, on retry, could escalate to account-level blocking. `requestOpenAiRemoteCompaction` now neutralizes reserved control tokens across the whole outgoing `input`, and the generic `requestRemoteCompaction` prompt/systemPrompt are neutralized too. Local summarization was already covered by the streaming-transport request-boundary fix.

### Changed

- `AgentLoopConfig.maintainContext` now receives a required cancellation-aware lifecycle (`signal`, `awaitEventDrain(invocationSignal)`). Agent loops compose the run and maintenance-invocation signals and pass that single signal to EventStream's FIFO consumer-drain barrier, so cancellation removes the pending drain at its owner instead of racing an orphaned wait.

## [0.10.0] - 2026-07-12

### Fixed

- The native-free token heuristic is now script-aware: common-BMP CJK characters (Hangul, unified/compat Han, Kana, CJK punctuation, full-width forms) are charged at 1 token each (measured o200k_base upper bound 0.96 tokens/char) and supplementary code points (surrogate pairs: rare Han extensions, emoji) at 1 token per code point, instead of chars/4 for everything. The old estimate undercounted Korean/CJK-heavy unsent context by 2–4x and could delay threshold compaction past the provider window; ASCII estimates are unchanged. `boundConversationTextForSummary` now derives its truncation cut from the text's own estimated token density, validates the complete assembled excerpt (elision marker included) against the estimator, and fails closed — bare marker only when the marker itself fits the budget, otherwise an empty excerpt, including when the computed input budget is non-positive — instead of assuming 4 chars/token and returning over-budget or unbounded text.

- A tool call for a name absent from the active tool set now appends a recovery hint pointing at `search_tool_bm25` (gated on a callable `search_tool_bm25`, matched by internal name or `customWireName`), so a model no longer abandons a discoverable tool such as `task` after a bare "Tool <name> not found"; the base error wording stays byte-for-byte stable when discovery is unavailable (#2042).

## [0.9.2] - 2026-07-09

### Fixed

- Follow-up queues can now mark individual messages as one-at-a-time, so interactive composer queues can remain sequential without disabling the existing batch mode for other callers.

## [0.8.2] - 2026-07-06
### Added

- Agent queues now expose ordered move helpers for steering and follow-up messages so callers can reorder pending work without removing and re-adding messages.

### Fixed

- Preserved inherited fork-context seed messages when a compacted child rebase receives only child-local normalized messages, avoiding seed loss after task-child compaction (#1567).

## [0.7.7] - 2026-06-28

### Fixed

- Mitigate leaked Anthropic-style `<invoke name="…">` tool-call envelopes across providers, not only `openai-codex`, while keeping Codex `to=functions.*` harmony-header mitigation provider-scoped.

## [0.7.4] - 2026-06-27

### Added

- Added `pruneAssistantToolArguments`: an isolated pre-compaction pruning pass that redacts stale `edit`/`write`/`apply_patch`/`ast_edit` tool-call argument payloads only when every touched path group has a later successful mutation, preserving tool-call identity (id/name/customWireName/signatures/intent/path hints), protecting latest/failed/ambiguous calls, and reporting separate stats from tool-result pruning. Reduces pre-compaction context pressure and the resident footprint of superseded large edit arguments.

## [0.7.3] - 2026-06-25
### Added

- Added Composer evidence publication gates in the agent loop, so Composer-harness turns emit structured evidence under defined publication conditions (#1106).

### Fixed

- Wired the previously-dead GPT-5 harmony-leak detector into the streamed assistant-message path for openai-codex turns: recoverable tool-argument leaks are now recovered and everything else is routed through the existing abort-retry/audit loop, and the contaminated streamed message is removed (abort-retry) or replaced (truncate-resume) from working context so the model does not replay its own leak as history. Added detection of the leaked Anthropic-style `<invoke name="…">` envelope dialect that gpt-5.5 intermittently emits as visible assistant text instead of a native function call (#1069).
- Detect proxy-level context overflow from empty responses: some proxies (notably LiteLLM) return an empty `content: []` with `stopReason: "stop"` and fabricated near-zero usage when the upstream context window is exceeded; the agent loop now recognizes this pattern and promotes it to an error so the existing overflow/compaction recovery path fires instead of freezing the session as a clean completion (#1102).
- Hardened the Composer trace mutation classifier and its recovery-target guard (#1105).

## [0.7.2] - 2026-06-24

### Fixed

- Reserved headroom when trimming OpenAI remote compaction input so `/responses/compact` requests stay below the model context window instead of filling the entire window.

## [0.6.2] - 2026-06-19

### Changed

- Token accounting no longer depends on a native embedded tokenizer. Token usage now anchors on provider-reported usage (`calculatePromptTokens`) and estimates only the unsent delta with a cheap heuristic (~chars/4 × 1.2); emergency compaction floors are unchanged. Compaction, branch summarization, and fork-seed paths were repointed off the removed native token-estimate alias. Part of dropping the bundled tiktoken/o200k tokenizer (#879).

## [0.5.4] - 2026-06-17

### Fixed

- Maintenance one-shot LLM calls now preserve active provider session state and the configured WebSocket transport preference. `SummaryOptions`, `HandoffOptions`, and `GenerateBranchSummaryOptions` accept `sessionId`, `providerSessionState`, and `preferWebsockets`, and `generateSummary`, `generateShortSummary`, `generateTurnPrefixSummary`, `generateHandoff`, `generateBranchSummary`, and `compact()` forward them through to `completeSimple` — previously these fields were dropped, so Codex/OpenAI-compatible compaction summaries, handoff generation, and branch summaries fell back to HTTP/SSE and lost `session_id` affinity even with `providers.openaiWebsockets: "on"`. Split-turn compaction now runs its history and turn-prefix summaries sequentially when they share a single provider WebSocket session, avoiding `websocket request already in progress`; non-WebSocket sessions still run them in parallel. `Agent` exposes a `preferWebsockets` getter so callers can forward the live transport preference (#736).

## [0.5.3] - 2026-06-16

### Fixed

- Bounded agent context growth, compaction, and token accounting for long-running sessions: `appendMessage` pushes in place instead of rebuilding the array; the append-only context keeps rolling per-message hashes instead of rescanning the full digest; an emergency-compaction floor that cannot be disabled now surfaces its reason; `getSessionStats` is single-pass; and `nativeCountTokens` skips the synchronous ~39 MB BPE tokenizer above a 2 MiB input cap, falling back to the cheap heuristic (#717).

## [0.5.2] - 2026-06-15

### Fixed

- Fixed compaction token estimation in Bun standalone binaries by loading the native tokenizer through the sibling native entrypoint instead of package-name dynamic resolution.

## [0.5.1] - 2026-06-14

- Version aligned with the 0.5.1 monorepo release; no functional changes in this package.

## [0.5.0] - 2026-06-13

### Fixed

- Fixed compaction cut-point selection when the newest retained context ends in an uncuttable tool result, so automatic compaction can keep the latest assistant/tool-result pair instead of falling back to a no-op cut.

### Changed

- Optimization Suite v3 Lane 2 (context cost): compaction token estimates now use a shared per-entry cache (`estimateEntryTokens`) keyed by a boundary-lossless fingerprint of the exact estimator fragments, covering `estimateEntriesTokens`, the `findCutPoint` reverse walk, and pruning candidate scoring — repeated full-session estimate p95 −97%, token totals exactly equal to fresh estimates and never stale after prune mutation. Pruned bash/search/grep tool results now carry a one-line digest notice (exit code, match/file count, first error line; capped at 1.25× the generic notice cost) instead of a bare truncation notice, with savings computed from the exact notice string; reads and other tools keep the generic notice. `trimOpenAiCompactInput` is O(n) via per-item serialized lengths and a running character sum (5k-item trim −99.9%) and is now exported.
- Optimization Suite v3 Lane 3 (serialization): `cloneJson` in the append-only context now uses a typed JSON-semantic recursive clone instead of a `JSON.parse(JSON.stringify())` round-trip (−36% median on clone-heavy paths), with exact JSON.stringify byte parity including the toJSON holder-key protocol (single get, no re-dispatch on replacement values), function/symbol dropping, sparse arrays, Dates, and prototype-bearing objects; the helper is now exported.

## [0.4.5] - 2026-06-12

### Changed

- Made tool-output pruning staleness-aware: results superseded by a later same-target result (re-read file, re-run search) or invalidated by a later successful edit/write are pruned before merely-old ones, including inside the recency protect window. New optional `PruneConfig.staleOverridableTools` (default `["read"]`) waives protected-tool immunity for superseded results while the most recent result per target stays protected. Target identity uses collision-proof canonical JSON tuple keys.
- `PruneResult` now returns `prunedEntries` so callers whose entry source materializes copies (e.g. blob-externalized session entries) can write mutations back into their canonical store.

### Fixed

- Preserved Cursor-native tool call rendering and execution through the agent tool-call path, including runtime tool details.

## [0.4.4] - 2026-06-10

- Version aligned with the 0.4.4 monorepo release; no functional changes in this package.

## [0.4.3] - 2026-06-10

### Fixed

- Separated a model's total context window from its safe input/prompt-packing budget in the compaction threshold. `effectiveReserveTokens`, `resolveThresholdTokens`, and `shouldCompact` now accept an optional `maxOutputTokens` and reserve at least that completion budget, so a large-output model (e.g. 400K context / 128K max output) caps input near 272K instead of 340K and cannot overflow the total window with reserved output ([#442](https://github.com/Yeachan-Heo/gajae-code/issues/442)).

## [0.4.0] - 2026-06-06

### Changed

- Refreshed agent-core package metadata for the GJC 0.4.0 release.

## [0.3.1] - 2026-06-05

### Fixed

- Moved the env-driven full message content capture warning into agent-core telemetry resolution so direct `@gajae-code/agent-core` consumers receive `full_content_capture_env_active` when `OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT=full` is used without an explicit `captureMessageContent` override.

### Changed

- Clarified that telemetry `summary` content capture emits bounded real-content snippets in `pi.gen_ai.*` attributes and is not redacted or PII-free.

## [0.2.4] - 2026-06-02

### Added

- Added agent options for provider request and stream retry budgets and thread them through streaming calls.

## [0.2.2] - 2026-05-31

### Changed

- Refreshed agent-core package metadata for the GJC 0.2.2 release.

## [0.2.1] - 2026-05-30

### Changed

- Refreshed agent-core package metadata for the GJC 0.2.1 release.

## [0.2.0] - 2026-05-28

### Changed

- Refreshed agent-core package metadata for the GJC 0.2.0 release.

## [0.1.3] - 2026-05-28

### Changed

- Released the current dev branch fixes with refreshed 0.1.3 package metadata.

## [0.1.2] - 2026-05-28

### Changed

- Updated package metadata for the Gajae Code npm publication.

## [0.1.1] - 2026-05-28

### Added

- Added `Agent.forceAbort()` so hosts can recover from provider/tool aborts that ignore cooperative cancellation without clearing conversation history.

## [15.3.0] - 2026-05-25
### Fixed

- Fixed `transformContext` receiving the loop config object as the `signal` argument instead of the actual `AbortSignal`, so hooks that check `signal.aborted` or call `signal.addEventListener` now work correctly under abort/timeout conditions
- Fixed `appendOnlyContext` not being re-evaluated after `setModel()` — the mode was decided once at session construction based on the initial model's provider, so switching from/to DeepSeek (or changing `provider.appendOnlyContext`) mid-session produced incorrect mode behavior

## [15.2.3] - 2026-05-22
### Added

- Added `onBeforeYield` hook support so user code can run right before the agent loop checks for follow-up messages

## [15.1.3] - 2026-05-17
### Added

- Added optional `telemetry` support to `generateSummary`, `generateHandoff`, `generateBranchSummary`, and `compact` options so compaction, handoff, and branch summary one-shot LLM calls can emit OpenTelemetry chat telemetry when enabled
- Added shared oneshot telemetry instrumentation for compaction, handoff, and branch summary calls, tagging spans with `pi.gen_ai.oneshot.kind` values such as `compaction_summary`, `compaction_short_summary`, `compaction_turn_prefix`, `handoff`, and `branch_summary`

## [15.1.2] - 2026-05-15
### Added

- Added `responseHeaders` to `ChatUsageEvent` and `ManualChatTelemetryOptions` so telemetry hooks receive captured lowercase upstream response headers for each chat span
- Added automatic gateway/proxy detection from response headers (`litellm`, `helicone`, `portkey`, `openrouter`) and stamped `pi.gen_ai.gateway.*` span attributes for detected routing metadata
- Added exported `detectGatewayFromHeaders` API for header-based gateway detection

## [15.1.0] - 2026-05-15
### Breaking Changes

- Removed the `@gajae-code/agent-core/compaction/handoff` exports from the package surface, including `extractHandoffDocument`, `createHandoffContext`, and `createHandoffFileName`
- Removed legacy telemetry constants from the public enum surface (including `AGGREGATE_ATTR`, `GenAIAttr.System`, and old `gen_ai.*` extension keys such as `gen_ai.request.service_tier`/cost/tool status/handoff fields) and replaced them with `OpenAIAttr`, `PiGenAIAttr`, and `PiGenAIAggregateAttr`

### Added

- Added `generateHandoff(messages, model, apiKey, options)` to `@gajae-code/agent-core/compaction` to generate a handoff document by calling the model directly, using live system/tool context and optional metadata
- Added generation filtering so the returned handoff document now includes only text content blocks from the model output
- Added support for defining `AgentTool` schemas with Zod, with legacy TypeBox schemas still supported when generating tool schemas for model calls
- Added `OpenAIAttr`, `PiGenAIAttr`, and `PiGenAIAggregateAttr` exports so consumers can reference the new `openai.*` and `pi.gen_ai.*` telemetry attribute keys directly
- Added `onChatUsage` to `AgentTelemetryConfig`, an always-fired hook receiving a `ChatUsageEvent` for every chat step that produced usage. The event carries the chat `span`, `agent`, `conversationId`, `stepNumber`, `model`, `provider`, `serviceTier`, `usage`, optional `cost`, and resolved dynamic `attributes` — independent of whether a `costEstimator` is configured.
- Added `agentLoopDetailed(...)` and `agentLoopContinueDetailed(...)` helpers that return the same event stream plus a `detailed()` result with run `telemetry` and `coverage`
- Added `onRunEnd` to `AgentTelemetryConfig` to receive `AgentRunSummary` and `AgentRunCoverage` at the end of each invocation
- Added run-level telemetry and coverage types/helpers (for example `AgentRunSummary`, `AgentRunCoverage`, `aggregateAgentRunSummaries`, and `aggregateAgentRunCoverage`) to package exports
- Added generic telemetry extension hooks for dynamic span attributes, provider/agent-name normalization, per-step cost deltas, warning callbacks, bounded summary content capture, and manual chat telemetry for non-loop model calls.
- Added opt-in OpenTelemetry instrumentation on the agent loop. Pass `telemetry: {}` (or a richer `AgentTelemetryConfig`) on `AgentLoopConfig` / `AgentOptions` / `createAgentSession({ telemetry })` to emit GenAI-semantic-convention spans plus `pi.gen_ai.*` extension attributes:
- `invoke_agent {agent.name}` wraps each `agentLoop` invocation with `gen_ai.operation.name=invoke_agent`, agent identity, conversation id, and `pi.gen_ai.agent.step.count`.
- `chat {model}` per provider call, parented under `invoke_agent`, with OTEL request/response/usage attributes (`gen_ai.request.{model,stream,temperature,top_p,top_k,max_tokens,presence_penalty,stop_sequences}`, `gen_ai.response.{model,id,finish_reasons,time_to_first_chunk}`, `gen_ai.usage.{input_tokens,output_tokens,cache_read.input_tokens,cache_creation.input_tokens,reasoning.output_tokens}`) and project extensions for reasoning effort, tool choice, available tools, usage totals, and cost.
- `execute_tool {tool.name}` per tool call, parented under `invoke_agent`, with `gen_ai.tool.{name,call.id,description,type}` plus the active context so user/MCP/provider spans created inside `tool.execute()` attach as children.
- One-shot `handoff` span available via the public `recordHandoff(...)` helper for agent-to-agent transitions.
- Added `AgentTelemetryConfig` hooks (`onSpanStart`, `onSpanEnd`, `costEstimator`), `agent` identity, `attributes` envelope merged onto every span, `captureMessageContent` toggle (defaults to the `OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT` env var) emitting OTEL-shaped `gen_ai.input.messages` / `gen_ai.output.messages` / `gen_ai.system_instructions` / `gen_ai.tool.call.arguments` / `gen_ai.tool.call.result`, and tracer/tracerName override surfaces.
- Added `Agent#setTelemetry(config)` so consumers can swap or disable instrumentation between invocations.
- Added `@opentelemetry/api` as a runtime dependency; SDK setup (exporters, samplers, processors) remains the host's responsibility per standard OTEL conventions. When no SDK is registered, helpers fall through to no-op spans with zero overhead.
- Added compaction APIs under `@gajae-code/agent-core/compaction`, including context compaction, branch summarization, handoff prompt/context helpers, pruning, token budgeting, prompt templates, and OpenAI `/responses/compact` helpers.

### Changed

- Changed handoff document generation to force `toolChoice: "none"` when calling the model so tool invocation is disabled during generation
- Changed `chat` spans to emit normalized provider identifiers in `gen_ai.provider.name` via OTEL-style values (for example `google` to `gcp.gemini`) instead of the legacy `gen_ai.system` label
- Changed service-tier telemetry to emit `openai.request.service_tier`/`openai.response.service_tier` only when supported by provider via `shouldSendServiceTier`, rather than always using `gen_ai.request.service_tier`
- Changed captured message payloads so full capture now records OTEL-structured message parts with `pi.gen_ai.request.messages`, `pi.gen_ai.system_instructions`, and `gen_ai.output.messages` including assistant `finish_reason`
- Changed the `agent_end` event payload to include optional `telemetry` and `coverage` fields when telemetry is enabled, while keeping the legacy payload shape when disabled
- Changed `invoke_agent` spans to include aggregate `pi.gen_ai.agent.*` attributes for chat/tool counts, latency, usage, cost, errors, and tool coverage

### Fixed

- Fixed intent-field injection for tool schemas defined with Zod by converting them to wire schema before mutation
- Fixed token accounting in `ChatUsageEvent` and usage summaries so `inputTokens` and `totalTokens` now include cached read/write input tokens
- Fixed `execute_tool` span attributes so `pi.gen_ai.tool.status` and `error.type` now reflect run-level tool outcomes (`ok`, `error`, `skipped`, `blocked`, `timeout`, `aborted`) instead of mapping all non-ok cases the same way
- Fixed `onRunEnd` callbacks to be safe and idempotent by invoking them once per run and swallowing thrown callback errors so they cannot fail or duplicate successful runs
- Fixed run telemetry to count interrupted, blocked, or otherwise skipped tool calls so run coverage and tool counters now include those paths
- Fixed chat failure handling so failed chat steps are still represented in run summaries when provider streaming throws before yielding an assistant message
- Fixed double-counting of interrupted tool calls in run summaries: the `runTool` early-return on a queued steering interrupt now defers to the post-batch tail sweep so each call is recorded exactly once
- Fixed `coverage.toolsInvoked` and run-summary tool counters under-reporting tool calls embedded in an aborted/errored assistant message — those calls now record a collector orphan with status `aborted` or `error`
- Fixed `AgentRunSummary.usage.inputTokens` so it now includes `cache_read` and `cache_write` input tokens, matching `ChatUsageEvent.inputTokens`
- Fixed span lifecycle hooks (`onSpanStart`, `onSpanEnd`) so a thrown user callback is caught and surfaced via `onTelemetryWarning` (`on_span_start_failed` / `on_span_end_failed`) instead of leaking and aborting the surrounding span
- Fixed unbounded recursion in summary content capture when a captured value contains a cyclic or deeply nested array — array recursion now respects the same depth cap as plain-object recursion and replaces back-references with `"[Circular]"`

## [15.0.1] - 2026-05-14
### Breaking Changes

- Raised the minimum required Bun version from >=1.3.7 to >=1.3.14

## [14.9.5] - 2026-05-12

### Added

- Added an `isError?: boolean` field on `AgentToolResult` so tools can flag a non-throwing failure (e.g. an aggregator that catches per-entry errors). `coerceToolResult` preserves the flag and the agent loop surfaces it as a tool error on the wire.

## [14.9.3] - 2026-05-10
### Added

- Added `onHarmonyLeak` option on `Agent`/loop config to receive GPT-5 Harmony leak audit callbacks
- Added harmony-leak detection and audit exports to the package index for programmatic leak detection and recovery hooks

### Changed

- Changed OpenAI code provider model runs to detect GPT-5 Harmony protocol leakage during streaming and automatically retry or recover tool calls instead of sending contaminated arguments downstream

### Security

- Hardened tool-call handling against leaked `to=functions.*` protocol tails by truncating or retrying before execution
- Hardened failure handling so repeated GPT-5 Harmony leak mitigation is retried only up to two times before escalating to an explicit error

## [14.9.0] - 2026-05-10
### Added

- Added `Agent#metadata` field forwarded to every API request; callers can set arbitrary provider metadata (e.g. `metadata.user_id`) once and have it applied to all subsequent stream calls without modifying per-call options
- Added `Agent#setMetadataResolver(fn)` for installing a function that resolves request metadata at call time. The `metadata` getter dispatches through the resolver on every read (including the snapshot taken per `prompt()`), so callers reflect mutable external state (e.g. live OAuth account UUID after a token refresh) without manual re-syncs. Plain `agent.metadata = …` continues to set a static value and clears any installed resolver.

### Added

- Added an `onSseEvent` agent option and loop config forwarding path for raw provider SSE diagnostics.

## [14.7.6] - 2026-05-07

### Added

- Added `hideThinkingSummary` option/getter/setter on `Agent` and `AgentLoopConfig`. Forwarded to the underlying stream call so providers can omit reasoning/thinking summaries on demand.
## [14.7.2] - 2026-05-06
### Added

- Added `loadMode` option to `AgentTool` to mark built-in tools as `essential` for initial loading or `discoverable` for search activation
- Added optional `summary` field to `AgentTool` definitions for one-line text used in tool discovery indexes

## [14.7.0] - 2026-05-04
### Breaking Changes

- Changed `Agent` API types so `systemPrompt` is now a list of prompt strings, requiring callers to pass and update system prompts via string arrays

### Changed

- Removed automatic project-context injection into each model call from loop logic

### Removed

- Removed the `projectPrompt` field from agent state/context and the `setProjectPrompt` mutator

## [14.6.2] - 2026-05-03

### Fixed

- Fixed unhandled promise rejection when `getApiKey` or any other async error occurs during `streamAssistantResponse`: agent loop IIFEs now catch and route errors through `EventStream.fail()`, which terminates the `for await` loop and lets `Agent#runLoop`'s catch block create a proper error assistant message instead of crashing

## [14.6.0] - 2026-05-02
### Fixed

- Fixed request cancellation before provider events by emitting an aborted assistant message and ending the stream with `stopReason: "aborted"`

## [14.5.10] - 2026-04-30

### Added

- Added an `onResponse` stream option for observing provider response metadata after response headers arrive.

## [14.2.0] - 2026-04-23

### Changed

- Changed tool dispatch to match model-returned tool calls by either internal tool name or custom wire name, enabling custom OpenAI tool names such as `apply_patch`.

## [14.0.1] - 2026-04-08
### Added

- Added `onAssistantMessageEvent` callback option to inspect assistant streaming events before they are emitted, enabling abort decisions before buffered events continue flowing
- Added `setAssistantMessageEventInterceptor()` method to dynamically set or update the assistant message event interceptor

## [13.13.0] - 2026-03-18

### Added

- Added `startup.checkUpdate` setting, set to `true` by default, can be disabled to skip the update check on agent initialization

## [13.12.7] - 2026-03-16

### Added

- Added overload for `prompt()` method accepting a string input with optional options parameter

### Fixed

- Fixed stale forced toolChoice being passed to provider after tools are refreshed mid-turn

## [13.9.16] - 2026-03-10
### Added

- Added `onPayload` option to `AgentOptions` to inspect or replace provider payloads before they are sent

## [13.9.3] - 2026-03-07

### Added

- Exported `ThinkingLevel` selector constants and types for configuring agent reasoning behavior
- Added `inherit` thinking level option to defer reasoning configuration to higher-level selectors
- Added `serviceTier` option to configure service tier for agent requests

### Changed

- Changed `thinkingLevel` from required string to optional `Effort` type, allowing undefined state
- Updated `setThinkingLevel()` method to accept `Effort | undefined` instead of `ThinkingLevel` string

## [13.4.0] - 2026-03-01
### Added

- Added `getToolChoice` option to dynamically override tool choice per LLM call

## [13.3.8] - 2026-02-28
### Changed

- Changed intent field name from `agent__intent` to `_i` in tool schemas

### Fixed

- Fixed synthetic tool result text formatting so aborted/error tool results no longer emit `Tool execution was aborted.: Request was aborted` style punctuation.
## [13.3.7] - 2026-02-27
### Added

- Added `lenientArgValidation` option to tools to allow graceful handling of argument validation errors by passing raw arguments to execute() instead of returning an error to the LLM

## [13.3.1] - 2026-02-26
### Added

- Added `topP`, `topK`, `minP`, `presencePenalty`, and `repetitionPenalty` options to `AgentOptions` for fine-grained sampling control
- Added getter and setter properties for sampling parameters on the `Agent` class to allow runtime configuration

## [13.1.0] - 2026-02-23

### Changed

- Removed per-tool `agent__intent` field description from injected schema to reduce token usage; intent format is now documented once in the system prompt instead of repeated in every tool definition
## [12.19.0] - 2026-02-22
### Changed

- Updated tool result messages to include error details when tool execution fails

## [12.14.0] - 2026-02-19

### Added

- Added `intentTracing` option to enable intent goal extraction from tool calls, allowing models to specify high-level goals via a required `_intent` field that is automatically injected into tool schemas and stripped from arguments before execution

## [12.11.0] - 2026-02-19

### Added

- Exported `AgentBusyError` exception class for handling concurrent agent operations

### Changed

- Agent now throws `AgentBusyError` instead of generic `Error` when attempting concurrent operations

## [12.8.0] - 2026-02-16

### Added

- Added `transformToolCallArguments` option to `AgentOptions` and `AgentLoopConfig` for transforming tool call arguments before execution (e.g. secret deobfuscation)

## [12.2.0] - 2026-02-13

### Added

- Added `providerSessionState` option to share provider state map for session-scoped transport and session caches
- Added `preferWebsockets` option to hint that websocket transport should be preferred when supported by the provider implementation

## [11.10.0] - 2026-02-10

### Added

- Added `temperature` option to `AgentOptions` to control LLM sampling temperature
- Added `temperature` getter and setter to `Agent` class for runtime configuration

## [11.6.0] - 2026-02-07

### Added

- Added `hasQueuedMessages()` method to check for pending steering/follow-up messages
- Resume queued steering and follow-up messages from `continue()` after auto-compaction

### Changed

- Extracted `dequeueSteeringMessages()` and `dequeueFollowUpMessages()` from inline config callbacks
- Added `skipInitialSteeringPoll` option to `_runLoop()` for correct queue resume ordering

## [11.3.0] - 2026-02-06

### Added

- Added `maxRetryDelayMs` option to AgentOptions to cap server-requested retry delays, allowing higher-level retry logic to handle long waits with user visibility

### Changed

- Updated ThinkingLevel documentation to include support for gpt-5.3 and gpt-5.3-openai-code models with 'xhigh' thinking level

## [11.2.0] - 2026-02-05

### Fixed

- Fixed handling of aborted requests to properly throw abort errors when stream terminates without a terminal event

## [10.5.0] - 2026-02-04

### Added

- Added `concurrency` option to `AgentTool` to control tool scheduling: "shared" (default, runs in parallel) or "exclusive" (runs alone)
- Implemented parallel execution of shared tools within a single agent turn for improved performance

### Changed

- Refactored tool execution to support concurrent scheduling with proper interrupt handling and steering message checks

## [9.2.2] - 2026-01-31

### Added

- Added toolChoice option to AgentPromptOptions for controlling tool selection

## [8.2.0] - 2026-01-24

### Changed

- Updated TypeScript configuration for better publish-time configuration handling with tsconfig.publish.json

## [8.0.0] - 2026-01-23

### Added

- Added `nonAbortable` option to tools to ignore abort signals during execution

## [6.8.0] - 2026-01-20

### Changed

- Updated proxy stream processing to use utility function for reading lines

## [6.2.0] - 2026-01-19

### Added

- Enhanced getToolContext to receive tool call batch information including batchId, index, total count, and tool call details

## [5.6.7] - 2026-01-18

### Fixed

- Added proper tool result messages for tool calls that are aborted or error out
- Ensured tool_use/tool_result pairing is maintained when tool execution fails

## [4.6.0] - 2026-01-12

### Changed

- Modified assistant message handling to split messages around tool results for improved readability when using Cursor tools

### Fixed

- Fixed tool result ordering in Cursor mode by buffering results and emitting them at the correct position within assistant messages

## [4.3.0] - 2026-01-11

### Added

- Added `cursorExecHandlers` and `cursorOnToolResult` options for local tool execution with cursor-based streaming
- Added `emitExternalEvent` method to allow external event injection into the agent state

## [4.0.0] - 2026-01-10

### Added

- Added `popLastSteer()` and `popLastFollowUp()` methods to remove and return the last queued message (LIFO) for dequeue operations
- `thinkingBudgets` option on `Agent` and `AgentOptions` to customize token budgets per thinking level
- `sessionId` option on `Agent` to forward session identifiers to LLM providers for session-based caching

### Fixed

- `minimal` thinking level now maps to `minimal` reasoning effort instead of being treated as `low`

## [3.33.0] - 2026-01-08

### Fixed

- Ensured aborted assistant responses always include an error message for callers.
- Filtered thinking blocks from Cerebras request context to keep multi-turn prompts compatible.

## [3.21.0] - 2026-01-06

### Changed

- Switched from local `@gajae-code/ai` to upstream `@gajae-code/ai` package

### Added

- Added `sessionId` option for provider caching (e.g., OpenAI code provider session-based prompt caching)
- Added `sessionId` getter/setter on Agent class for runtime session switching

## [3.20.0] - 2026-01-06

### Breaking Changes

- Replaced `queueMessage`/`queueMode` with steering + follow-up queues: use `steer`, `setSteeringMode`, and `getSteeringMode` for mid-run interruptions, and `followUp`, `setFollowUpMode`, and `getFollowUpMode` for post-turn messages
- Agent loop callbacks now use `getSteeringMessages` and `getFollowUpMessages` instead of `getQueuedMessages`

### Added

- Added follow-up message queue support so new user messages can continue a run after the agent would otherwise stop
- Added `RenderResultOptions.spinnerFrame` for animated tool-result rendering

### Changed

- `prompt()` and `continue()` now throw when the agent is already streaming; use steering or follow-up queues instead

## [3.4.1337] - 2026-01-03

### Added

- Added `popMessage()` method to Agent class for removing and retrieving the last message
- Added abort signal checks during response streaming for faster interruption handling

### Fixed

- Fixed abort handling to properly return aborted message state when stream is interrupted mid-response

## [1.341.0] - 2026-01-03

### Added

- Added `interruptMode` option to control when queued messages interrupt tool execution.
- Implemented "immediate" mode (default) to check queue after each tool and interrupt remaining tools.
- Implemented "wait" mode to defer queue processing until the entire turn completes.
- Added getter and setter methods for `interruptMode` on Agent class.

## [1.337.1] - 2026-01-02

### Changed

- Forked to @gajae-code scope with unified versioning across all packages

## [1.337.0] - 2026-01-02

Initial release under @gajae-code scope. See previous releases at [badlogic/pi-mono](https://github.com/badlogic/pi-mono).

## [0.31.0] - 2026-01-02

### Breaking Changes

- **Transport abstraction removed**: `ProviderTransport`, `AppTransport`, and `AgentTransport` interface have been removed. Use the `streamFn` option directly for custom streaming implementations.

- **Agent options renamed**:
  - `transport` → removed (use `streamFn` instead)
  - `messageTransformer` → `convertToLlm`
  - `preprocessor` → `transformContext`

- **`AppMessage` renamed to `AgentMessage`**: All references to `AppMessage` have been renamed to `AgentMessage` for consistency.

- **`CustomMessages` renamed to `CustomAgentMessages`**: The declaration merging interface has been renamed.

- **`UserMessageWithAttachments` and `Attachment` types removed**: Attachment handling is now the responsibility of the `convertToLlm` function.

- **Agent loop moved from `@gajae-code/ai`**: The `agentLoop`, `agentLoopContinue`, and related types have moved to this package. Import from `@gajae-code/pi-agent` instead.

### Added

- `streamFn` option on `Agent` for custom stream implementations. Default uses `streamSimple` from pi-ai.

- `streamProxy()` utility function for browser apps that need to proxy LLM calls through a backend server. Replaces the removed `AppTransport`.

- `getApiKey` option for dynamic API key resolution (useful for expiring OAuth tokens like GitHub Copilot).

- `agentLoop()` and `agentLoopContinue()` low-level functions for running the agent loop without the `Agent` class wrapper.

- New exported types: `AgentLoopConfig`, `AgentContext`, `AgentTool`, `AgentToolResult`, `AgentToolUpdateCallback`, `StreamFn`.

### Changed

- `Agent` constructor now has all options optional (empty options use defaults).

- `queueMessage()` is now synchronous (no longer returns a Promise).
