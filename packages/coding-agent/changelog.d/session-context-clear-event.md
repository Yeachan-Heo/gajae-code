### Added

- Extensions can subscribe to `session_context_clear`, which fires once after a context clear succeeds, whatever started it: `/clear`, an SDK or remote `context.clear`, an extension's `ctx.clearContext()`, the task executor or ACP. It carries the unchanged `sessionId` and does not fire for a refused or failed clear, or for input that only looks like `/clear`.
