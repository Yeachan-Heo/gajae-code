### Added

- Reuse the existing GPT-6.2 Astra/Sol prompt overlay for GPT-6.3 Astra, retaining existing model matches, host precedence, tool gating, and duplicate protection. OpenAI's migration guide recommends starting with the existing prompt: https://developers.openai.com/api/docs/guides/latest-model?model=gpt-6.3-astra.

### Changed

- Move the ten Astra bindings in ASTRA-Lite, ASTRA-Default, ASTRA-Heavy, ASTRA + Fable, and ASTRA + Fable + Opus to GPT-6.3 Astra without changing their reasoning effort or other models. GPT-6.2 Sol and existing user-selected models remain unchanged.
