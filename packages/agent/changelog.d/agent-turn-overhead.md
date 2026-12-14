### Changed

- Avoid loading the default model catalog for injected models and skip unnecessary conversion keys for the built-in role filter.
- Avoid cloning already-published callback updates when no listener is attached, while preserving managed staging and live listener changes.
