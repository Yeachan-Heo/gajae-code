### Fixed

- GJC now reads the values in a project `.env` as Bun does also where it has to read the file itself: in a compiled GJC, in a `gjc --tmux` pane on macOS, in a `gjc --tmux --worktree` pane, and for a variable that the shell exports blank. `\n` in double quotes is a line break, a quoted value can span several lines, and escapes in quotes are kept the same way. GJC's own reading left the first as a backslash and an `n`, and cut the second at the end of its first line. References such as `$NAME` can still differ, because GJC resolves some that Bun leaves empty or unexpanded, for example a reference in `.env.development` to a name that only `.env` sets. Your own `.env` files are read as before.
- A project `.env` that declares `__proto__` no longer stops GJC at startup.
