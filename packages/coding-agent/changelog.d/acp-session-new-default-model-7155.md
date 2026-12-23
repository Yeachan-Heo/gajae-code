### Fixed

- ACP `session/new` now binds the configured `modelRoles.default` when the session starts without an active model, so the model config option is exposed and prompts are admitted instead of failing with `model_not_selected`.
- ACP `session/new` keeps an explicit startup `--thinking` level when that default model is bound instead of replacing it with the default role's level suffix or the model's own default level.
- ACP automatic startup binding is now a server-side one-shot startup-only path that honors `enabledModels`, rejects non-default models, is prohibited on the generic ACP control surface, and leaves required explicit startup options their own deadline window before the bounded state tail.
- ACP automatic startup binding resolves the first enabledModels-allowed default-chain fallback and propagates a host-side deadline so timed-out validation releases session admission and remains retryable.
