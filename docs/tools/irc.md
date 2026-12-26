# irc

> Send short prose messages to other live agents in the current process.

## Source
- Entry: `packages/coding-agent/src/tools/irc.ts`
- Model-facing prompt: `packages/coding-agent/src/prompts/tools/irc.md`
- Key collaborators:
  - `packages/coding-agent/src/registry/agent-registry.ts` — process-global live agent directory.
  - `packages/coding-agent/src/session/agent-session.ts` — side-channel reply generation and history injection.
  - `packages/coding-agent/src/prompts/system/irc-incoming.md` — no-tools auto-reply prompt.
  - `packages/coding-agent/src/tools/descriptors.ts` — tool availability gating.
  - `packages/coding-agent/src/config/settings-schema.ts` — `irc.enabled` default.
  - `packages/coding-agent/src/modes/controllers/event-controller.ts` — renders IRC events into chat UI.
  - `packages/coding-agent/src/modes/utils/ui-helpers.ts` — formats `[IRC]` transcript lines.
  - `packages/coding-agent/src/task/executor.ts` — carries `irc.enabled` into subagents.

## Inputs

### `op: "list"`

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `op` | `"list"` | Yes | Lists peers visible to the caller. |

### `op: "send"`

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `op` | `"send"` | Yes | Sends one message to one peer or to `"all"`. |
| `to` | `string` | Yes | Peer id such as `0-Main`, or `"all"` for broadcast. Whitespace is trimmed. |
| `message` | `string` | Yes | Message body. Whitespace is trimmed; empty-after-trim is rejected. |
| `awaitReply` | `boolean` | No | Wait for prose replies. Defaults to `true` for direct messages and `false` for `to: "all"`. |

## Outputs
- Single-shot `AgentToolResult`; no streaming updates.
- `content` is one text block.
  - `list` returns either `No other live agents.` or a bullet list headed by `<n> peer(s):`.
  - `send` returns delivery summary text, then optional `## Replies`, `## Failed`, and `Unknown / unavailable peers:` sections.
- `details` is structured metadata:
  - `list`: `{ op, from, peers, channels }`
  - `send`: `{ op, from, to, delivered, replies?, failed?, notFound? }`
- The tool does not return raw IRC frames, message ids, or a transcript object.

## Flow
1. `IrcTool.createIf` only constructs the tool when `irc.enabled` is on and the session has both an `AgentRegistry` and `getAgentId` (`packages/coding-agent/src/tools/irc.ts`).
2. Tool discovery adds another gate in `packages/coding-agent/src/tools/descriptors.ts`: `irc` is available only when `irc.enabled` is on and the session exposes both an agent registry and an agent id.
3. `execute` resolves the process-global registry and sender id. Missing either returns a text error result instead of throwing.
4. `op: "list"` calls `registry.listVisibleTo(senderId)`, which exposes every other agent in flat namespace whose status is `running` or `idle` (`packages/coding-agent/src/registry/agent-registry.ts`).
5. `list` formats human-readable lines and returns `channels` as `['all', ...peerIds]`. These are logical targets only; there is no channel join state.
6. `op: "send"` trims `to` and `message`; missing values produce text errors.
7. `send` resolves targets:
   - `to === "all"`: all visible peers.
   - otherwise: one exact registry id, excluding self and excluding peers not in `running`/`idle`.
8. `send` chooses `awaitReply = params.awaitReply ?? !isBroadcast`.
9. Each target is dispatched in parallel via `target.session.respondAsBackground(...)`. One slow or failing peer does not block dispatch to the others.
10. `respondAsBackground` accepts each delivery into the recipient's volatile current-session exchange queue before observing it in the recipient or main UI, and before reporting sender delivery success:
    - `awaitReply === false`: accepts/queues the incoming message, then emits its `irc_message` event and forwards the display-only relay to the main session UI.
    - `awaitReply === true`: renders `packages/coding-agent/src/prompts/system/irc-incoming.md` and runs `runEphemeralTurn` with `toolChoice: "none"`. After a reply succeeds, it constructs and accepts/queues the ordered incoming + auto-reply pair, commits its IRC roster claim, then emits both `irc_message` events and forwards both display-only relays. A failed or aborted reply turn accepts and surfaces nothing.
11. Injection delivers as soon as the exchange can be accepted: an idle recipient appends it immediately through `#flushPendingBackgroundExchanges`, and a streaming recipient admits it as one steering cohort (`Agent.steerCohort`) that the live run commits at its next tool boundary. A batch no live run accepts stays queued for the next agent event, and an admitted batch stays queued until its records are committed, so a run that ends before that boundary (a session switch aborts the outgoing turn) still appends the exchange to the outgoing session's history.
12. `send` aggregates `delivered`, `replies`, `failed`, and `notFound`, then returns one text summary plus matching `details`.

## Modes / Variants
- `list`: enumerate visible peers and logical channels.
- `send` direct message: one exact peer id, default synchronous auto-reply.
- `send` broadcast: `to: "all"`, default fire-and-forget (`awaitReply: false`) to every visible peer.
- `send` with `awaitReply: false`: recipient records the incoming message but does not generate a reply.
- `send` with `awaitReply: true`: recipient performs a no-tools ephemeral LLM turn and returns prose.

## Side Effects
- Session state
  - Reads from the process-global `AgentRegistry`.
  - Accepts each IRC delivery into a process-local, volatile recipient exchange queue before recipient/main observations and sender success. This acceptance is not durable delivery.
  - Emits `irc_message` session events on recipient sessions after acceptance.
  - Flushes accepted IRC custom messages into recipient history after the current stream finishes.
  - For non-main recipients, forwards display-only relay observations into the main session UI after acceptance; these relays are not persisted to the main agent history. Observer failures are isolated from accepted delivery.
  - Subagents inherit `irc.enabled` from task executor settings.
- User-visible prompts / interactive UI
  - IRC events render as `[IRC]` transcript lines in the TUI.
  - Auto-replies are generated from `packages/coding-agent/src/prompts/system/irc-incoming.md` and explicitly forbid tool use.
- Background work / cancellation
  - `send` starts one background `respondAsBackground` call per target.
  - The caller's `AbortSignal` is forwarded into each background reply turn.
- Network
  - No IRC server connection.
  - When `awaitReply: true`, the recipient may make model-provider API calls through `runEphemeralTurn`.
- Filesystem
  - No direct filesystem writes in the tool itself.

## Limits & Caps
- Availability gates:
  - `irc.enabled` defaults to `true` in `packages/coding-agent/src/config/settings-schema.ts`.
  - `irc` is available only when the session exposes an agent registry and an agent id, in addition to `irc.enabled` (`packages/coding-agent/src/tools/descriptors.ts`).
- Visibility scope: only peers in status `running` or `idle` are addressable via `listVisibleTo`.
- Reply execution:
  - No tools are available in auto-reply turns (`toolChoice: "none"` in `runEphemeralTurn`).
  - No internal timeout, retry, backoff, rate limit, or reply length cap is defined in `irc.ts`; behavior relies on the underlying model stream and any upstream API limits.
- Flush scheduling: event-driven, no polling. Idle recipients append immediately; a busy recipient hands each exchange to the live run's steering queue, which commits it at the next tool boundary, and any batch that cannot be admitted yet is retried on the next agent event (`#flushOrSchedulePendingBackgroundExchanges` in `packages/coding-agent/src/session/agent-session.ts`).

## Errors
- The tool returns text errors, not thrown exceptions, for:
  - missing registry: `IRC is unavailable in this session.`
  - missing sender id: `IRC is unavailable: caller has no agent id.`
  - missing `to`: `` `to` is required for op="send". ``
  - missing `message`: `` `message` is required for op="send". ``
  - unknown op: `Unknown irc op.`
- Unknown, self-addressed, non-running, and non-idle direct targets are reported under `details.notFound` and in the text footer `Unknown / unavailable peers:`.
- If a target has no attached session, it is treated as not found.
- Exceptions from reply generation before awaited-exchange acceptance are caught per-target and surfaced under `details.failed` as `{ id, error }`; other recipients still complete. A provider failure or sender abort therefore emits no `irc_message` observations and accepts no recipient exchange. Recipient/main observer failures after acceptance are isolated and do not turn a delivered exchange into a sender failure.
- If no target succeeds, `send` still returns normally with `No recipients received the message.` and optional `failed`/`notFound` metadata.

## Notes
- This is IRC-like naming only. There are no servers, sockets, nick registration, auth handshakes, channels beyond `all`, or commands such as join/part/topic.
- Addressing is by exact agent id from the registry; there is no fuzzy lookup or aliasing.
- `channels` in `list` is synthetic output: `all` plus visible peer ids. Nothing is persisted across calls as channel membership.
- Recipient history, not sender history, receives accepted IRC custom messages when the recipient flushes its current-session queue. Acceptance is process-local and volatile: it does not promise durable storage, fsync, recovery, deduplication, or replay across process loss.
- A background reply carries the history root used to generate it. When the question and reply land across a `/clear` root, both stay visible in the transcript and are excluded from model input, including after resume. Returning to the original branch with `/tree` before delivery lets the pair enter that branch's model context as usual.
- No-reply messages use the recipient's history root at acceptance. They remain in model input after resume on that root, but are transcript-only if delivery crosses a `/clear`.
- On resume under a `/clear` root, older IRC exchanges without a recorded source root are transcript-only because they may have been generated before the clear.
- The main UI may show IRC relays for conversations it was not part of, but those relay records are explicitly display-only.
- Because reply generation snapshots in-flight assistant text, a recipient can answer based on partially streamed context.
- Direct self-messaging is rejected by resolving the target as unavailable.

## IRC hub

- `Alt+I` (the remappable `app.hub.irc.open` action) opens the session hub directly on its **IRC** tab.
- `/hub irc` opens the same IRC tab without a keyboard shortcut. The command palette also exposes the IRC hub action, including when its shortcut is unbound.
- The IRC tab is read-only. Only viewing the latest messages there clears unread history. The main transcript retains compact arrival notices instead of duplicating message bodies. The first live notice can show the resolved Hub shortcut; rebuilds do not consume the hint.
- History is runtime-only, bounded to 10,000 observations and 16 MiB of UTF-8 payload. Oversized observations are omitted. Replay suppression tracks up to 100,000 identities before refusing unseen arrivals. The tab projects at most 2,048 rows from 64 KiB of source with explicit elision markers.
- A successful `/fork` clears history and resets roster delivery; failed or cancelled forks preserve both.

## Hidden peer roster reminders

When the live peer roster changes, an eligible model turn receives one hidden single-line reminder listing stable agent ids and roster labels. The initial empty roster produces no reminder; a later transition to empty does. Running/idle status changes alone do not count as a roster change.

Normal turns commit an atomic roster claim on successful completion. Awaited IRC auto-replies defer that commit until their incoming + auto-reply exchange is accepted; failed or aborted reply turns release the claim for a later retry. Isolated `/btw` turns do not acquire or commit roster claims. These reminders are context-only and never appear in the transcript or persisted history.