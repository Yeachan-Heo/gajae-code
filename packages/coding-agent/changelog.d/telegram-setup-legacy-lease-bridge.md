### Fixed

- Telegram setup again excludes a concurrent pre-upgrade client pairing the same bot: besides its per-user lease directory it also takes the legacy `gjc-telegram-setup` lease when that directory is private and owned by the current user, so an old and a new client can no longer both call `getUpdates` and abort pairing with a conflict. An existing legacy path that cannot be safely validated now fails closed instead of skipping the legacy lease.
- Telegram setup recovers an aged empty ownerless legacy lock left by an interrupted pre-upgrade publisher, using fenced publication so a paused legacy publisher cannot enter the successor's lock.
- Telegram setup refuses a shared, non-sticky temp parent for its lease directories, where another user could swap a validated directory before the lock file is created.
