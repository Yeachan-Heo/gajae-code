### Fixed

- Telegram notifications no longer end a session's subscription when a single frame exceeds the 5 s local-work budget. Provider queueing and flood-control waits pause that budget while local receipt persistence still consumes it, every cancelled subscription logs its session id and reason and re-subscribes while its SDK attachment is still live with bounded retries after repeated replacement failures, and outstanding frame work and cleanup receipts are bounded (#8808).
- An idle Telegram session whose topic grace window expired after its last admission now re-attaches to its existing forum topic by obtaining a current identity header from the live host generation, while preserving the same-chat, unexpired foreign lease, and duplicate topic id fences (#8808).
