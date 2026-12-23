### Fixed

- On Windows, the `gjc` and `gajaessi` CLI launchers now resolve `bun.exe` through `PATH` and exit with status 127 when Bun is missing, instead of invoking a bare `bun` that could run a project-local executable. The published `bin` entries now point at the `.cmd` launchers, which keep a POSIX shell first line for Unix installs.
