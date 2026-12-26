### Fixed

- Fenced async workflow hydration and ask-tool publication against session switches, restore fences, generation changes, and disposal so stale refreshes cannot publish tools or durable workflow state.
- Cancelled persisted-history continuation and ordinary prompt admission promptly when aborted during workflow signature probes, preserving the original preflight cancellation instead of hydrating a replacement workflow.
- Reattached the workflow ask tool on cached durable workflow turns after a non-explicit active tool reset while still respecting explicit-empty selections.
- Kept uncommitted-only restart cleanup from forcing workflow hydration while preserving recovery warnings and receipt rechecks.
