### Fixed

- On Windows, the `gjc` and `gajaessi` CLI launchers now resolve `bun.exe` through `PATH` and exit with status 127 when Bun is missing, instead of invoking a bare `bun` that could run a project-local executable. The package `bin` entries remain shebang-bearing POSIX executables (`bin/gjc.js`, `bin/gajaessi.js`) for direct Unix execution, while Windows shim resolution targets the shipped `.cmd` launchers.
- The `gjc` and `gajaessi` launchers scrub `BUN_OPTIONS` and `BUN_INSPECT_PRELOAD` before starting Bun so an inherited preload cannot execute before the source entrypoint runs.
