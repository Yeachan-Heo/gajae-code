### Fixed

- The SDK operation registry now declares `live_session` for the controls that can return it once another process holds the session under `enforce`: `mode.plan.set`, `thinking.set`, `thinking.cycle`, `bash.execute`, `runtime.reload` and `service_tier.set`. They already answered `live_session`; only the turn controls and `session.delete` declared it.
