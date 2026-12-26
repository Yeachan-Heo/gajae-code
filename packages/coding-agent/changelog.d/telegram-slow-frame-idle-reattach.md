### Fixed

- Telegram notifications no longer end a session's subscription when a single frame exceeds the 5 s local-work budget, provider queueing and flood-control waits no longer consume that budget, and every cancelled subscription logs its session id and reason and re-subscribes while its SDK attachment is still live (#8808).
- An idle Telegram session whose topic grace window expired after its last admission now re-attaches to its existing forum topic by obtaining a current identity header from the live host generation, while preserving the same-chat, unexpired foreign lease, and duplicate topic id fences (#8808).
