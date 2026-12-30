### Fixed

- Switching models while `/handoff` is generating no longer closes the active Codex provider session and fails the one-shot request; the provider state stays open until the handoff settles. The handoff successor now also persists the latest live model selection taken during preparation, so reopening it restores the model the user chose.
