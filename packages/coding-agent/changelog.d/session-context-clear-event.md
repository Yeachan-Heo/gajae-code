### Added

- Extensions can subscribe to `session_context_clear`, which fires once after a context clear takes effect, whatever started it: `/clear`, an SDK or remote `context.clear`, an extension's `ctx.clearContext()`, the task executor or ACP. It carries the unchanged `sessionId`. It also fires when the clear took effect but saving it then reported an error, so the clear call rejects; it does not fire for a clear refused before it took effect, or for input that only looks like `/clear`.
