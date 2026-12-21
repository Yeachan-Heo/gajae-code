### Fixed

- `gjc -p` now captures this run's net workspace patch before session teardown when the run ends on exhausted HTTP 429 retries, so benchmark callers receive the partial edits instead of an empty patch while the 429 failure status is preserved.