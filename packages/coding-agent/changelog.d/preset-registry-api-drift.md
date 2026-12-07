### Fixed

- A cached model preset registry no longer becomes unreadable when a signed revision names a model API this build does not support. Removing `google-gemini-cli` in 0.22.4 made every cache holding an older revision fail with "Registry primary cache state is unreadable.", and `gjc models presets refresh` could not recover it. Such rows are still covered by signature and digest verification and are skipped when presets load. (#8262)
