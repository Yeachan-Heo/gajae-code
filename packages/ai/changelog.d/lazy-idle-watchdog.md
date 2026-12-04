### Changed

- `iterateWithIdleTimeout` now uses a single lazy deadline watchdog timer and a single stream-lifetime `AbortSignal` listener instead of allocating per-item `setTimeout`, `clearTimeout`, `addEventListener`, and `Promise.race` wrappers, preserving first-event, keepalive, slow-consumer, and 32-bit timer ceiling semantics.
