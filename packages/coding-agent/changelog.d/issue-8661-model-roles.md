### Fixed

- Align the `/model` Roles editor with the approved mock: show the Scopes sidebar heading and the primary `Enter pick · F2 presets · Esc cancel · ↑↓ move · Type to search all` footer keymap, and surface the active preset's effective role bindings.
- Keep image-role selections usable for first-party OpenAI Responses image-generation models (such as `openai/gpt-5.5`) in the TUI picker and SDK model-defaults validation.
- Preserve an explicitly configured `retry.fallbackRevertPolicy` for the lifetime of an active migrated role chain, and clear it once no active chain depends on a legacy `retry.fallbackChains` tail.
