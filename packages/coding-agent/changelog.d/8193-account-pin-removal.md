### Fixed

- Removing an account while `gjc accounts pin --persistent` is running no longer leaves the provider blocked by a pin to a deleted account. Logout clears matching pins even through a symlink to the same agent directory and preserves pins for other credential stores (#8193).
