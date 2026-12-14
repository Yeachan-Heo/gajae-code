### Fixed

- Clearing an extension source whose providers exist only through runtime registration (done for every active source when a session is created) now drops just those providers' models instead of reloading the whole catalog, so models and discovery state other providers published at runtime survive and `task` subagents whose chain starts with an `agy/...` selector run on agy instead of silently starting on the next chain entry (#8270).
