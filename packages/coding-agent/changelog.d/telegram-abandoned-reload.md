### Fixed

- Retry a Telegram daemon upgrade when the requesting session dies before reloading the old daemon, including attested legacy generation-3 owners and reused requester PIDs, and attach to a compatible replacement instead of restarting it (#8511).
