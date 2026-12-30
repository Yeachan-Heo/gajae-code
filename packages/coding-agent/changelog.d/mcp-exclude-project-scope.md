### Added

- Added the public `excludeProjectScope` option to MCP discovery for embedders that need user-only configuration: native MCP discovery skips project-scoped server files and project `disabledServers`, non-native providers drop project-level items before name collisions are resolved, and the excluded project root is not validated. Default discovery is unchanged, and an explicit `configPath` still takes precedence.
- Added `requireProjectMcpOptIn` to session creation so hosts can require explicit consent for project MCP servers, including plugin bundles, without disabling user registrations. Hosts can also set `GJC_DISABLE_PROJECT_PLUGINS=1` to exclude project plugins.
