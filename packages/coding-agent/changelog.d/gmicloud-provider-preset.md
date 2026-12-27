### Added

- `gjc setup provider --preset gmicloud` (aliases: `gmi`, `gmi-cloud`): OpenAI-compatible custom provider for GMI Cloud (`GMI_API_KEY`, live `/v1/models` discovery, model-scoped developer-role, reasoning-effort, and max-token-field overrides for documented models, and Responses API routing for GPT-6.2 and GPT-6.3).

### Changed

- `discovery.apiByModelPrefix` now also accepts `openai-responses`, so discovered models can be routed to the Responses API.
