### Performance

- Omit the redundant `assistantMessageEvent.partial` snapshot from `message_update` payloads built by `toAgentWireEventPayload()`, since `event.message` already carries the same accumulated `AssistantMessage` — halving per-delta JSON serialization work and wire bytes across both the SDK WebSocket host and the notifications bus host.
