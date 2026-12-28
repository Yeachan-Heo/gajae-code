### Fixed

- Harness dispatch intents are crash-durable before the prompt is sent, and pre-v3 session states without a durable intent are fenced at startup instead of risking a duplicate dispatch.
- A synchronous SDK send failure before frame handoff clears its matching harness dispatch intent as non-admitted instead of leaving a permanent `dispatch-outcome-unknown` fence; failures after frame handoff remain fenced.
