### Added

- `AuthStorage.login` accepts a `persist` option that wraps each credential write the login makes (after its interactive steps), for example to hold a lock just around persistence.
