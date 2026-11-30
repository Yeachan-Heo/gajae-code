### Added
- `sdkEndpointAttachedClients(sessionId)` reports how many SDK clients are attached to the endpoint this process serves for a session, leaving out observer-only sockets such as an idle chat daemon. It returns `undefined` when the process serves no endpoint for that session.
