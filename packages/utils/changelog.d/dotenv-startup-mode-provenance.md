### Fixed

- Keep a shell value such as `GJC_SESSION_OWNERSHIP=off` when the only project file that repeats it belongs to a mode that a user or agent `.env` set through `BUN_ENV` or `NODE_ENV`. Those files are read after the project files are chosen, so that mode's project files were never loaded. A mode that a project file assigns is still covered, including one it leaves empty.
