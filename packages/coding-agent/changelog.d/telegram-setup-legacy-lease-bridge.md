### Fixed

- Telegram setup again excludes a concurrent pre-upgrade client pairing the same bot: besides its per-user lease directory it also takes the legacy `gjc-telegram-setup` lease when that directory is owned by the current user, keeping it owner-writable but cross-user searchable (0711) so later users can check for an active legacy lock without a persistent permission denial. An existing legacy path that cannot be safely validated now fails closed instead of skipping the legacy lease.
- Telegram setup recovers an aged empty ownerless legacy lock left by an interrupted pre-upgrade publisher, using fenced publication so a paused legacy publisher cannot enter the successor's lock.
- Telegram setup refuses a shared, non-sticky temp parent for its lease directories, where another user could swap a validated directory before the lock file is created.
