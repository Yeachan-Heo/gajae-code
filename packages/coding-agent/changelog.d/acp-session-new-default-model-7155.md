### Fixed

- ACP `session/new` now binds the configured `modelRoles.default` when the session starts without an active model, so the model config option is exposed and prompts are admitted instead of failing with `model_not_selected`.
