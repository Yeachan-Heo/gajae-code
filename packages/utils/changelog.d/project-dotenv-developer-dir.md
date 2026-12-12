### Fixed

- On macOS, a project `.env` can no longer use `DEVELOPER_DIR` to choose the program behind `/usr/bin/git` and the other Apple command shims, for GJC's own calls or for bash tool commands, or the toolchain directory GJC searches for a tool missing from `PATH`. To select an Xcode, set `DEVELOPER_DIR` in the command itself, or export it in the launching shell and remove it from the project `.env`: an exported value identical to the project's is ignored without a message.
