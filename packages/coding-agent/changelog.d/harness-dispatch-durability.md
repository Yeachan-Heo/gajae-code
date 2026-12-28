### Fixed

- Harness dispatch intents are crash-durable before the prompt is sent, a directory that cannot be opened for the containing-directory sync fails closed before dispatch, and pre-v3 session states without a durable intent are fenced at startup instead of risking a duplicate dispatch.
- A synchronous SDK send failure before frame handoff clears its matching harness dispatch intent as non-admitted instead of leaving a permanent `dispatch-outcome-unknown` fence; failures after frame handoff remain fenced.
- Pre-acceptance host rejections including `busy` publish `admitted:false` on the control response and `turn.result`, so harness recovery clears only proven non-admitted intents.
- Recovery persists a narrowly scoped `ownerNeverStarted` proof so a legacy schema-v1 session proven never started is not fenced; other ambiguous v1 states remain fenced.
- The native notifications host advertises `turn_prompt_correlation_v1` in its v3 hello only while a live raw-frame consumer is attached, alongside the SDK-only Bun host.
- Reconciled `terminal_ok` host outcomes retain correlated completion evidence so finalization and completion receipts succeed, and overlapping prompt submits are rejected before they can replace the active pending-terminal buffer.
- A zero-send operate rejection from a busy host keeps the session submit-ready across its observation window, a delayed ACK cannot overwrite terminal evidence already reconciled from the host, cached terminal replay preserves `admitted:false` refusal evidence, reconciliation arms terminal recovery for newly discovered commands, reconciled cancellation outcomes remain failed prompts, and idle submission reconnects before capability gating.
