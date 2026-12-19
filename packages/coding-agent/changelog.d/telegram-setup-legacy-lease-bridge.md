### Fixed

- Telegram setup again excludes a concurrent pre-upgrade client pairing the same bot: besides its per-user lease directory it also takes the legacy `gjc-telegram-setup` lease when that directory is private and owned by the current user, so an old and a new client can no longer both call `getUpdates` and abort pairing with a conflict.
- Telegram setup refuses a shared, non-sticky temp parent for its lease directories, where another user could swap a validated directory before the lock file is created.
