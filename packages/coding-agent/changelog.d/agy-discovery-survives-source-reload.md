### Fixed

- Clearing an extension source's provider registrations (done for every active source when a session is created) no longer drops models other providers published through runtime discovery, so `task` subagents whose chain starts with an `agy/...` selector run on agy instead of silently starting on the next chain entry (#8270).
