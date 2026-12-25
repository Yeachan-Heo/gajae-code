### Fixed

External control surfaces now preserve typed failure reasons instead of collapsing them into generic unavailable states. Harness CLI owner routing keeps the `EndpointUnreachableError` cause (including `owner-socket-permission-denied`), and submit distinguishes `owner-not-started`, `owner-startup-failed`, `owner-lease-expired`, `owner-socket-unreachable`, and socket permission failures. The SDK WebSocket client classifies connection failures as `host_unreachable`, `dns_failure`, `network_timeout`, or `connection_reset`, and late ACP `agent_failed` diagnostics publish an explicit failure update instead of being dropped after settlement.
- Request routing and finalization/observation reports now carry the same distinct owner socket failure codes as submit.
- SDK reconnect exhaustion preserves typed transport failure codes while retaining reconnect diagnostics and the legacy `reconnect_exhausted` fallback for unclassified socket errors.
- ACP failure diagnostic updates include `_meta.gjcTurnFailed` and are delivered for late provider failures associated with a settled turn.
