### Performance

- The Telegram notification daemon now renews every attached session's topic lease in a single topic-registry publication per 5-second ownership heartbeat. Each publication rewrites the whole `telegram-topics.json` registry (about 1 MB with a long topic history), and renewing one session at a time repeated that write once per attachment, so five attached sessions produced one full rewrite per second.

### Fixed

- A failed Telegram topic-lease write now rolls back only the leases it renewed. It no longer restores a snapshot taken before the persist queue, which could undo a topic state change, such as a pending archive, that another queued write had already committed.
