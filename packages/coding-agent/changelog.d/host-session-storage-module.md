### Added

- SDK hosts can set `GJC_SESSION_STORAGE_MODULE` to an absolute path or `file:` URL naming a module that builds the `SessionStorage` used by broker-launched session hosts; a value supplied by a project `.env` is ignored.
- With a host session storage module configured, non-empty per-session `env`/`unsetEnv` overrides are refused and broker-launched hosts must read a broker-issued store probe before opening a session, so the broker and session host instantiate the same store even when the target project's `.env` or a replaced module would select another backend; empty overlays are accepted as no-ops. Windows UNC module paths share one identity across server/share casing.
