### Changed

- Register the `subsession` tool for eligible interactive SDK WebSocket parents. Spawn and control hosted turns by parent-local handle without exposing connection credentials, accepting authority overrides, or treating wait timeout as cancellation.

- Bind internal hosted-child control to eligible interactive parent sessions, with lazy scoped Router startup, async turn observations and session teardown. The resolved manager and invocation-only `--allow-persisted-children` consent gate saved-child admission before enrollment. The flag remains hidden pending usable tool and native support.

- Add concrete pinned Router child capabilities over the enrolled parent connection: owned prompts, exact-run steer/abort, result and transcript reads, and scoped close. Broker-generated turn reservations and Q26 reconciliation reject foreign/revoked leases and mismatched runs; attachment alone never confers ownership. Confirmed close frees capacity while uncertainty retains it.

- Add private connection-owned child close through the existing exact substrate cleanup. Foreign/revoked leases and payload authority are rejected; concurrent/repeated close is idempotent, and uncertain release retains the root capacity slot. Public close and master admission are unchanged.

- Add internal persistent parent-to-Broker connection ownership and distinct parent spawn admission through the existing driver. Socket loss or replacement revokes the parent lease; payload identities never confer ownership. A private single-use inherited-context barrier blocks child turns until persisted credential authority and effective tool restrictions are installed. Parent launches drop Broker-ambient credentials, and failed installation closes the exact child. A durable four-host root cap counts starting, idle and closing children until proven release. Seed cancellation is bound to the owning lease and exact run, including revocation during acceptance; unrelated successor turns cannot be aborted. Router attachment, public turn controls and master spawn admission remain unchanged. Native positive-path support depends on #8378; production tool integration remains pending.

- Reconcile post-send parent spawn uncertainty by the original request key so aborted or terminal-uncertain spawns cancel and close the exact child, or retain an actionable uncertain outcome instead of reporting no dispatch.
