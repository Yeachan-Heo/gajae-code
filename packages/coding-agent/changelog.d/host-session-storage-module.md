### Added

- SDK hosts can set `GJC_SESSION_STORAGE_MODULE` to an absolute path or `file:` URL naming a module that builds the `SessionStorage` used by broker-launched session hosts; a value supplied by a project `.env` is ignored.
- With a host session storage module configured, per-session `env`/`unsetEnv` overrides are refused so the broker and session host run the same store configuration; Windows UNC module paths share one identity across server/share casing.
