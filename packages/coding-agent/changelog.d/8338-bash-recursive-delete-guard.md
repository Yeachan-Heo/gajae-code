### Fixed

- The bash tool refuses `rm -r` and `find -delete` commands that would delete the filesystem root, the home directory, the session root, or a parent of the working directory, including `rm -rf "$HOME"` after a per-command `HOME=...` prefix and forms hidden in command substitutions, `eval`, `env -S`, `xargs`, assignments and `cd` (#8338).
- Guarded Bash tool calls skip shell snapshots, including custom aliases, functions and options, so a restored alias cannot change the command after preflight.
- The deletion guard follows `cd --` and refuses relative recursive deletion when `CDPATH` could redirect the directory change.
- Bash deletion preflight checks partial globs through directory links, distinguishes unset from empty variables, and refuses unsafe shell nesting, function scope, unsupported dialects and path changes.
- Preflight bounds brace expansion, accounts for `sudo` home resets and dynamic `find` actions, and checks directory identity for bind mounts and case-sensitive Windows paths.
- Deletion preflight resolves `cd -P` physically, refuses later recursive deletion after opaque path-changing commands such as `git clone`, `git checkout` and archive extraction, maps Windows POSIX-rooted paths through the selected Git Bash/Cygwin/MSYS shell root when known, and keeps `mktemp`-assigned deletion targets fail-closed.
- Recursive deletion preflight invalidates default `read`/`mapfile`/`readarray` destinations, checks BSD `xargs -J` replacements, tracks `shopt` glob options such as `nocaseglob`, follows trailing-slash symlinks, resolves Cygwin direct mounts before drive-prefix shorthand, and fails closed for PTY login shells and ACP client terminals whose command resolution or filesystem context cannot be verified.
- Deletion preflight parses `trap` options before selecting the handler, fails closed on unsupported or ambiguous trap forms, and rechecks deferred trap handlers against later shell state and handler mutations.
