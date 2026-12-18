### Added

- SDK sessions now have durable, identity-bound exit receipts that survive broker and client restarts; clients can query `session.exit_receipt` and acknowledge them with `session.acknowledge_exit_receipt` instead of inferring session end from heartbeat age
