### Fixed

- `Continue here` now completes when a broker-hosted session finishes disposing after its endpoint has already disappeared. The handover fence is no longer mistaken for a stale close target, so the terminal claims the session instead of stopping on the held-session warning.
