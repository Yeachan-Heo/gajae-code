### Added

- `gjc setup provider --preset morse` (alias: `trymorse`): OpenAI-compatible custom provider for Morse (`MORSE_API_KEY`, seeded `vendor/model` ids including uncensored variants). Reasoning effort follows each model's advertised `reasoning_efforts`, and image-capable seeded ids keep image input.
- Provider presets can declare per-model `modelInput` modalities for seeded model ids.

### Fixed

- OpenAI models-list discovery accepts `reasoning_efforts` given as plain strings (`["none", "low", "high"]`) and maps `none` to the lowest level; a seeded `models.yml` entry without its own reasoning metadata keeps the levels its provider's discovery advertised.
