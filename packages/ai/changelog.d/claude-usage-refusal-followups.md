### Fixed

- An auth-broker client no longer drops an account's access-denied state because of a report from an older broker, which can carry a later time than the provider's answer. The state ends on this client's own successful check, a new login, or a report from an updated broker.
- Access-denied records kept in memory while their file could not be written are now saved once the file is usable again, instead of being lost on restart.
