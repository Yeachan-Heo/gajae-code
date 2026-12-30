### Fixed

- After a Claude usage request ends on a `429` with `Retry-After`, the account's usage is not requested again until that time has passed (at most 60 seconds). It could be requested again after about 10 seconds before.
