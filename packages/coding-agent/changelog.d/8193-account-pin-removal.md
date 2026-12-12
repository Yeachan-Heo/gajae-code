### Fixed

- Removing an account while `gjc accounts pin --persistent` is running no longer leaves the provider blocked by a pin to a deleted account. Logout also preserves pins for other credential stores (#8193).
