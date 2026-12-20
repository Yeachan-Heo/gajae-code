### Fixed

- `auth.accounts.list` now marks an account `active: true` only when it is the enabled stored credential requests for the current session would use at the provider's current address; wrong-address, shadowed, and overridden rows report `active: false` (#8492).
