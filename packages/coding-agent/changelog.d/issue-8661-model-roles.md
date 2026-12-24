### Fixed

- Align the `/model` Roles editor with the approved mock: show the Scopes sidebar heading and the primary `Enter pick · F2 presets · Esc cancel · ↑↓ move · Type to search all` footer keymap, and surface the active preset's effective role bindings.
- Keep image-role selections usable for first-party OpenAI Responses image-generation models (such as `openai/gpt-5.5`) in the TUI picker and SDK model-defaults validation.
- Clear `retry.fallbackRevertPolicy` when the last legacy `retry.fallbackChains` tail is removed at runtime, matching startup normalization.
