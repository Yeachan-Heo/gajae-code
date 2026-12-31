# Non-compaction auto-retry policy

This document describes the standard API-error retry path in `AgentSession`.

It explicitly excludes context-overflow recovery via auto-compaction. Overflow is handled by compaction logic and is documented separately in [`compaction.md`](../docs/compaction.md).

## Implementation files

- [`../src/session/agent-session.ts`](../packages/coding-agent/src/session/agent-session.ts)
- [`../src/config/settings-schema.ts`](../packages/coding-agent/src/config/settings-schema.ts)
- [`../src/modes/controllers/event-controller.ts`](../packages/coding-agent/src/modes/controllers/event-controller.ts)
- [`sdk.md`](./sdk.md) for the external machine interface.

## Scope boundary vs compaction

Retry and compaction are checked from the same `agent_end` path, but they are intentionally separated:

1. `agent_end` inspects the last assistant message.
2. `#isRetryableError(...)` runs first.
3. If retry is initiated, compaction checks are skipped for that turn.
4. Context-overflow errors are hard-excluded from retry classification (`isContextOverflow(...)` short-circuits retry).
5. Overflow therefore falls through to `#checkCompaction(...)` instead of standard retry.

So: overload/rate/server/network-style failures use this retry policy; context-window overflow uses compaction recovery.

## Retry classification

`#isRetryableError(...)` requires all of the following:

- assistant `stopReason === "error"`
- `errorMessage` exists
- message is **not** context overflow
- `errorMessage` matches transient transport/envelope patterns or `isUsageLimitError(...)`

Current retryable inputs are regex/string-classified:

- transient transport/envelope failures, including Anthropic stream-envelope failures before `message_start`
- overloaded/provider-returned-error wording
- rate limit / usage limit / too many requests
- HTTP-like server classes: 429, 500, 502, 503, 504
- service unavailable / server/internal error
- provider-suggested retry wording, including OpenAI `retry your request` failures
- network/connection/socket failures, refused/closed connections, upstream connect/reset-before-headers, socket hang up, timeout/timed out, fetch failed, terminated, retry delay wording, and unexpected socket close messages
- canonical idle-stream watchdog stalls (`stream stalled while waiting for the next event`); in the legacy single-model path these remain retryable but use the bounded `retry.maxRetries` budget
- canonical local snapshot failure classification (`errorKind: "local_snapshot_failure"`, or the stable `Managed fallback attempt could not produce a serializable event snapshot` message prefix for restored sessions) is recognized, but only so the failure can be routed to its immediate-surface policy below — it is never re-issued

Managed fallback uses structured transport facts and typed provider error codes when available. A structured classification of `other` becomes the bounded `unknown` fallback class; error prose cannot promote it to quota or transient. Regex classification is retained only as a legacy fallback.

### Bare-default admissions

A session with no explicit `retry.*` settings and a single-model default role (no managed fallback) does not use the classification list above on its own. It admits only these content-free failures:

- canonical first-event and idle-stream watchdog aborts, recognized from the typed timeout fact or an exact canonical sentinel message
- the OpenAI Codex `server_is_overloaded`, `server_error`, and `internal_error` events, recognized from that provider's typed code or the exact canonical `Codex error event … (code=<code>)` message with no conflicting transport facts. Explicit Codex terminal vetoes (for example `invalid_prompt` or `invalid_function_parameters`, including a `server_error` whose message carries `Request blocked (code=invalid_prompt)`) and terminal-error wording are never admitted, on this path or under configured `retry.*` settings
- the generic OpenAI Responses `server_is_overloaded` terminal envelope, recognized from the exact statusless `openaiErrorCode` and matching `providerCode`
- Anthropic's typed `overloaded_error` envelope, recognized by parsing the error envelope and requiring both the outer `type` and the nested `error.type` to match
- the OpenAI-compatible Chat Completions `invalid_tool_call` stream error, which a server sends when it could not parse the tool call the model wrote. It is recognized from the exact `errorCode` on a failure without a status or other transport facts. It never exceeds `retry.maxRetries`, whatever the message says. It is checked against the failed attempt only, so it is also admitted after earlier tool results in the same run

Overload and Codex server/internal-error admissions therefore require a provider-specific typed signature (or, for Codex, its exact canonical error-event message), while watchdog admissions accept only their canonical sentinel messages. Every admission additionally requires that the attempt carry no assistant text, thinking, or tool call and no conflicting transport facts; a status-bearing or otherwise typed failure surfaces instead. Untyped or noncanonical overload and timeout wording never authorizes a replay.

### Local snapshot failures (surface immediately, no retry)

`local_snapshot_failure` is a local machinery fault, not provider evidence. The retained producer shape is deterministic, so re-streaming the same request only reproduces the same local defect; it is surfaced immediately instead of being amplified across identical retries:

- Surfaces immediately with the original producer-boundary diagnostic, regardless of `retry.*` settings.
- Never charges the fallback controller (the started attempt's provisional charge is discarded), never advances models, never emits `model_fallback_switched`, and never mutates or rotates credentials.

### Local buffer overflows (surface immediately, no retry)

`local_buffer_overflow` (`errorKind`, or the stable `Managed fallback attempt exceeded the provisional event buffer limit` message prefix for restored sessions) is the sibling local staging fault: the provisional managed-attempt buffer exceeded its cap. Like snapshot failures, re-streaming the same request reproduces the same oversized response, so it is never retried:

- Surfaces immediately with the original local diagnostic, regardless of `retry.*` settings.
- Like snapshot failures, it never charges the fallback controller (the started attempt's provisional charge is discarded), never advances models, never emits `model_fallback_switched`, and never mutates or rotates credentials.

## Retry lifecycle and state transitions

Session state used by retry:

- `#retryAttempt: number` (`0` means idle)
- `#retryPromise: Promise<void> | undefined` (tracks in-progress retry lifecycle)
- `#retryResolve: (() => void) | undefined` (resolves `#retryPromise`)
- `#retryAbortController: AbortController | undefined` (cancels backoff sleep)

Flow (`#handleRetryableError`):

1. Read `retry` settings group.
2. If `retry.enabled === false`, stop immediately (`false`, no retry started). Managed provider-fallback failures keep their own chain policy; local snapshot and buffer-overflow failures surface immediately regardless of this setting.
3. Increment `#retryAttempt`.
4. Create `#retryPromise` once (first attempt in a chain).
5. In the legacy single-model path, ordinary transient errors retry without an attempt limit. Typed provider-overload replays, canonical idle-stream watchdog stalls, and unknown/no-code errors stop after `retry.maxRetries`. Managed fallback instead uses its controller's per-entry `fallback.maxAttempts` budget.
6. Compute exponential full-jitter delay capped at `retry.maxDelayMs`. Managed fallback ignores Retry-After when calculating ordinary retry delays and advances when its attempt budget is consumed. **Exception: typed concurrency-saturation failures** (provider `error_type: "concurrency_limit_exceeded"`) enter a dedicated polling loop bounded by `fallback.concurrencyWaitMs` (default 5 minutes). This loop respects the provider's Retry-After header with a principled minimum poll interval (`CONCURRENCY_POLL_MIN_INTERVAL_MS = 1000ms`), enabling fine-grained rate-limit recovery before consuming fallback attempts or advancing to another entry. The polling loop tracks poll count independently of elapsed time: `max_polls = ceil(fallback.concurrencyWaitMs / 1000ms)`, preventing the budget from being wasted on too-frequent retries when Retry-After is `0`. Once the polling budget is spent or poll count exceeds the ceiling, the failure takes the ordinary rate-limit path. Legacy parsed provider retry-after values still override computed backoff and are capped at `retry.maxDelayMs`.
7. For usage-limit errors, call auth storage (`markUsageLimitReached(...)`); if credential switching succeeds, force delay to `0`, otherwise use the applicable backoff.
8. Eligible ordered role-array fallback chains advance on entry-budget exhaustion. A selected fallback entry remains sticky until the head selector's rate-limit cooldown expires, when `retry.fallbackRevertPolicy: cooldown-expiry` probes it again on a new turn.
9. Emit `auto_retry_start`.
10. Remove the trailing assistant error message from agent runtime state (kept in persisted session history).
11. Sleep with abort support.
12. Schedule `agent.continue()` through the post-prompt task scheduler (`delayMs: 1`) for the same prompt generation.

### What resets retry counters

`#retryAttempt` resets to `0` in these cases:

- first successful non-error, non-aborted assistant message after retries started (emits `auto_retry_end { success: true }`)
- retry cancellation during backoff sleep
- max retries exceeded path

`#retryPromise` resolves/clears when retry chain ends (success, cancellation, or max-exceeded), via `#resolveRetry()`.

## Preferred credential quota fallback

`--prefer-credential <selector>` gives one active stored OAuth credential first priority without pinning it:

```bash
gjc --prefer-credential id:15
gjc --prefer-credential email:name@example.com
gjc --prefer-credential anthropic/id:15
gjc --resume --prefer-credential id:15
```

The selector works for any provider backed by a multi-account OAuth credential pool; it is not Anthropic-specific. API-key credentials and runtime `--api-key` overrides are intentionally outside this soft-selection path, and `--credential` (the hard pin) and `--prefer-credential` are mutually exclusive.

A usable preferred credential is placed ahead of candidates ordered by the provider's existing balanced/earliest-reset ranking. A content-free quota or rate-limit failure marks that row blocked, switches immediately to another active candidate, and replays the request with zero delay — the same `markUsageLimitReached` credential-switch path documented above under "What starts a retry", step 7. The fallback row then remains sticky for the session like any other credential switch. Partial assistant output or tool execution still prevents replay, and exhaustion of every row surfaces the final error without a retry loop, including the earliest stored `blockedUntil` as a `retryable at <ISO-8601>` hint. `403 forbidden` remains an authorization failure and never mutates quota state.

An unqualified selector (no `provider/` prefix) must match exactly one active OAuth provider's credential pool; an ambiguous match across providers fails startup and asks for an explicit `provider/<selector>` prefix. Once resolved, the model that the session ends up using must belong to that same provider — a default model, restored session model, or explicit `--model` from a different provider fails closed with an error naming both providers, instead of silently stranding the preference.

## Backoff and max-attempt semantics

Settings:

- `retry.enabled` (default `true`)
- `retry.maxRetries` (default `3`)
- `retry.baseDelayMs` (default `2000`)
- `retry.maxDelayMs` (default `300000`)
- `retry.requestMaxRetries` (default `5`) — provider request retries before a stream is established; counts retries, not the initial request
- `retry.streamMaxRetries` (default `5`) — provider stream replay retries for replay-safe transient stream failures; counts retries, not the initial stream attempt

Attempt numbering:

- attempt counter is incremented before max-check
- start events use current attempt (1-based)
- max-exceeded end event reports `attempt: this.#retryAttempt - 1` (last attempted retry count)

Backoff uses capped exponential full jitter. With default settings the maximum jitter windows are:

- attempt 1: 2000 ms
- attempt 2: 4000 ms
- attempt 3: 8000 ms

Managed fallback uses capped exponential full jitter and `fallback.maxAttempts` (including the initial request) to schedule ordinary attempts. **Exception: typed concurrency-saturation failures** (provider `error_type: "concurrency_limit_exceeded"`) enter a dedicated polling loop bounded by `fallback.concurrencyWaitMs` before the ordinary attempt-budget path. The polling loop respects provider Retry-After headers with a principled 1-second minimum interval, bounded by `ceil(fallback.concurrencyWaitMs / 1000ms)` polls. This prevents budget waste when Retry-After is `0` while allowing fine-grained rate-limit recovery before consuming fallback attempts. Rate-limit selector cooldown is recorded when the entry advances or exhausts, rather than interrupting its remaining attempts. Credential rotation retains its existing policy. `retry.maxDelayMs` caps legacy retry delays including provider hints; zero retains the existing uncapped backoff setting. In the legacy single-model path, transient errors have unbounded attempts except canonical idle-stream watchdog stalls, which are bounded by `retry.maxRetries`; unknown/no-code errors use the same bound.

## Abort mechanics

### Explicit retry abort

`abortRetry()`:

- aborts `#retryAbortController` when backoff is active and reports whether it did
- resolves the retry promise only when it cancelled that active backoff; a retry whose controller already cleared (live request or pending continuation) keeps `isRetrying` set so callers abort it through `abort()`

If abort hits while sleeping, catch path emits:

- `auto_retry_end { success: false, finalError: "Retry cancelled" }`
- resets attempt/controller

### Global operation abort interaction

`abort()` calls `abortRetry()` before aborting the active agent stream. This guarantees retry backoff is cancelled when user issues a general abort.

### TUI interaction

The configured interrupt (default `Esc`) cancels automatic retry on the first press. It does not request an immediate retry. The countdown disappears when the wait expires; the cancel hint stays visible while a retry is waiting for the provider. For a live prompt, the normal user interrupt also stops the in-flight request and restores queued input to the editor. Explicit `retryNow()` remains available to programmatic callers.

A focused ordinary menu receives interrupt/back first. Dismissing the menu does not interrupt the retry. Ctrl+C follows the composer clear rules: a focused nonblank draft is cleared first without aborting retry backoff, a following press with an empty composer aborts active work (including retry backoff), and idle double-press still exits. Hook workflow dialogs retain their separate workflow-interrupt policy; inline hook input handles Escape locally.

On `auto_retry_end`, it clears the retry loader and countdown state; the central interrupt handler stays installed.

## Streaming and prompt completion behavior

A prompt's full settlement (`#settleEndedInFlight(..., "full")`) awaits `#waitForPostPromptRecovery()` after the agent run ends. That helper loops until `#retryPromise`, the TTSR resume promise, and outstanding post-prompt recovery tasks have all settled.

Effect:

- a prompt call does not fully resolve until any started retry chain finishes (success/failure/cancel)
- retry lifecycle is part of one logical prompt execution boundary

This prevents callers from treating a retrying turn as complete too early.

## Controls: settings and SDK actions

### Configuration knobs

The standard retry controls are defined in the settings schema under `retry`:

- `retry.enabled`
- `retry.maxRetries`
- `retry.baseDelayMs`
- `retry.maxDelayMs`

Fallback candidates are configured as ordered selector arrays on preset `model_mapping` roles, top-level `modelRoles`, or `task.agentModelOverrides`; `fallback.maxAttempts` controls the total request-time attempts per concrete entry. Resolution-time unavailable, unauthenticated, and unknown entries advance immediately without consuming that budget.

An entry that fails out of a managed chain (advance or exhaustion) opens a circuit in the shared model registry, so later turns, chain restarts, and sibling sessions such as subagents skip it without spending its attempt budget again. The cooldown starts at `fallback.circuitCooldownMs` (default 60s) and doubles on each consecutive open up to `fallback.circuitMaxCooldownMs` (default 30m); an accepted response on the entry closes the circuit and resets the escalation. A typed Retry-After replaces the local cooldown, so sibling sessions also wait for the provider-specified time. After the cooldown the circuit is half-open. The first session to resolve the entry claims a probe lease for one cooldown window, and other sessions keep skipping the entry until the probe succeeds (closing the circuit) or fails (re-opening it with a doubled cooldown). With `retry.fallbackRevertPolicy: cooldown-expiry`, the next turn probes the head again. Every chain resolver, including profile activation, the model selector, and subagent resolution, consults the same circuit state. The last chain entry is never skipped, and a chain whose entries are all open still probes the first one. Set `fallback.circuitCooldownMs: 0` to disable the breaker.

On settings load, a source-aware one-shot migration still reads legacy `retry.fallbackChains` and combines the effective role chain with its ordered, deduplicated legacy tail into the corresponding role array. The legacy key is ignored after migration; it is not a retry configuration surface.

Programmatic toggles in session:

- `setAutoRetryEnabled(enabled)` writes `retry.enabled`
- `autoRetryEnabled` reads `retry.enabled`
- `isRetrying` reports whether retry lifecycle promise is active

### External control

External clients observe retry lifecycle through the [SDK machine interface](./sdk.md). The removed RPC command surface and `RpcClient` helpers are not supported.

## Event emission and failure surfacing

Session-level retry events:

- `auto_retry_start { attempt, maxAttempts, delayMs, errorMessage }`
- `auto_retry_end { success, attempt, finalError? }`
- `model_fallback_switched { eventId, from, to, reason, role, scope, activeIndex, chainLength, attemptsUsed }` — emitted once for each real fallback-model switch

Propagation:

- emitted through `AgentSession.subscribe(...)`
- forwarded to extension runner as extension events
- exposed to external clients through SDK event subscriptions
- in the TUI, `model_fallback_switched` updates the fallback-model status/notice and `EventController` consumes retry lifecycle events for loader/error UI

Final failure surfacing:

- On max-exceeded or cancellation, `auto_retry_end.success === false`
- TUI shows: `Retry failed after N attempts: <finalError>`
- Extensions/hooks receive `auto_retry_end` with same fields
- SDK clients receive the same event stream

## Permanent stop conditions

Retry stops and will not auto-continue when any of these occur:

- `retry.enabled` is false, or legacy retry settings have not been explicitly configured (`legacyRetryConfigured` fail-closed gate) — except for the bare-default admissions listed above
- error is not retry-classified
- error is context overflow (delegated to compaction path)
- max retries exceeded
- user cancels retry through the session/SDK action, Ctrl+C, or the second interrupt while retry backoff is still active and no ordinary menu owns the key
- global abort (`abort`) cancels retry first

A new retry chain can still start later on a future retryable error after counters reset.

## Operational caveats

- Managed fallback uses typed transport facts and provider error codes; regex text matching is limited to the legacy retry path.
- Retry strips the failing assistant error from **runtime context** before re-continue, but session history still keeps that error entry.
- SDK clients observe retry state through session events and state updates.
- Fallback state is driven by the configured ordered role array and remains on a selected fallback entry across later user prompts. A real model change emits the canonical `model_fallback_switched` event rather than a legacy retry-fallback event.
- Temporary provider-session scopes retain and restore their own fallback controller and provider state when unwound; an authoritative model selection commits those temporary scopes.

## Provider request/stream retry budgets

The provider budgets are deliberately separate from session auto-retry:

```yaml
retry:
  requestMaxRetries: 4
  streamMaxRetries: 100
```

`requestMaxRetries` maps to provider SDK/fetch retry counts for request setup failures such as retryable 5xx/408/429/network errors. `streamMaxRetries` maps to provider-specific stream replay loops that are safe to repeat without duplicating visible assistant output. Providers that cannot safely replay a stream continue to surface the terminal error so the session-level auto-retry layer can decide whether to retry the turn.

Fail-fast cases stay fail-fast: invalid credentials (after any credential-refresh path is exhausted), unsupported model/provider configuration, malformed requests, context overflow, explicit user aborts, and permanent quota failures are not treated as transient provider budget candidates.
