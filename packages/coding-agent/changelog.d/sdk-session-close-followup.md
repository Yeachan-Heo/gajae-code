### Fixed

- Default-key `session.close` retries once with a derived recovery key only when the listed session is terminal or `terminalUncertain`. A nonterminal row that is merely not live, such as one with a stale heartbeat or mismatched incarnation, no longer triggers a second close. Explicit idempotency keys still never auto-retry.
- `session.list` no longer returns the broker-internal recovered-close marker; close recovery still survives a broker restart.
