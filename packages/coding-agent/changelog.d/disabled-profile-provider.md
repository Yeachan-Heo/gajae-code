### Fixed

- Interactive startup warns when a saved profile depends on disabled providers, and explicit `--model` and `--mpreset` choices still apply. `model.profile.set` returns a generic `invalid_input` for disabled providers and missing credentials without revealing provider names or credential status.
