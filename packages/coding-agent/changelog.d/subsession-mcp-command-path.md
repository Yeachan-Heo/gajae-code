### Fixed

- Hosted subsessions now bind inherited stdio MCP authorization to the effective command-resolution PATH and PATHEXT environment, so a reused broker cannot resolve a different executable while reusing the parent authorization.
