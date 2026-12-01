### Added

- Built-in `agy` provider (`antigravity-acp`) selectable in `/model` across all roles (`default`, `executor`, `architect`, `planner`, `critic`, `all-targets`) and reasoning effort suffixes (`:<effort>`) with credentialless `allowUnauthenticated` registration, `models.yml` schema validation, and session working-directory forwarding.

### Changed

- `/model` qualified selector auto-discovery (`resolveModelCommandSelection`) now checks `getRefreshableProviders()` with case-insensitive matching before falling back to `getDiscoverableProviders()`, enabling cold-cache online refresh on `/model <role> agy/<model>[:<effort>]`.
