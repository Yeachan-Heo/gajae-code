### Added

- Add an official `agy` CLI usage provider (`agy usage --json`) and optional `disabled` flag on `UsageLimit` so disabled quota windows are distinguished from 100% remaining. A bare `agy` command is resolved on the operator's `PATH`, never a project-loaded one, and broker-backed stores keep the last `agy` usage result across restarts.
