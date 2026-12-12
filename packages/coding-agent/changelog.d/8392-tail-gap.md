### Fixed

- `gjc sdk session tail --cursor` now replays events from the saved checkpoint, reports the missing sequence range as `retention_gap` when events have expired, and fails on that gap with `--strict` ([#8392](https://github.com/Yeachan-Heo/gajae-code/issues/8392)).
