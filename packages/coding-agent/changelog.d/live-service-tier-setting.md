### Fixed

- Changing Service Tier in the TUI `/settings` now applies to the running session from the next model request, records the change for `/new` and resume, refreshes the ultrafast indicator immediately, and reports apply failures instead of silently leaving the old tier active (#8824).
