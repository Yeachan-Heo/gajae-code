### Added

- Built-in `agy` provider (`antigravity-acp`) selectable in `/model` across text/role targets (`default`, `executor`, `architect`, `planner`, `critic`, `all-role-agents`) and reasoning effort suffixes (`:<effort>`) with credentialless `allowUnauthenticated` registration, `models.yml` schema validation, session working-directory forwarding, and runtime ACP `usage_update` context-window refinement (respecting explicit `models.yml` overrides).

### Changed

- `/model` qualified selector auto-discovery (`resolveModelCommandSelection`) now checks `getRefreshableProviders()` with case-insensitive matching before falling back to `getDiscoverableProviders()`, enabling cold-cache online refresh on `/model <role> agy/<model>[:<effort>]`.
