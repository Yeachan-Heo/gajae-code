### Added

- Added `--confine`, which keeps a session inside its cwd and descendants and out of ordinary `--continue`/`--resume`. On macOS the shell runs like a fresh container that shares only that directory: a cleared environment, a private home and temp directory, no host git configuration, and no access to host user files, the keychain, or launchd. Confined transcripts are written as session version 6, so older binaries refuse them instead of resuming them unconfined. `eval`, `python`, and interactive `pty` bash are unavailable in a confined session.

### Fixed

- Confined sessions now keep that boundary on Cursor file callbacks, edits through in-root symlinks, lifecycle forks, and persistent task children.
- Confined file reads, writes, and patch deletes now go through a descriptor-pinned walk beneath the session root, so a parent directory swapped for a symlink after the path check cannot redirect them outside it.
- Confined task children no longer fail to start when their managed transcript was already persisted, and an explicit child transcript path is created confined instead of being rejected.
- Confined `--continue` no longer stops at a newer, oversized opposite-scope transcript before reaching an older matching one.
- The welcome screen's recent sessions skip a v6 transcript whose header lacks the confined scope, as listing and resume already do.
- Resolving a write conflict in a confined session, one at a time or all at once with `conflict://*`, re-checks and reads the target through the confined path.
- Confined sessions disable automatic project context discovery and language servers, including project plugins.
- Confined directory reads, `search`, `find`, `ast_grep`, and `ast_edit` require the sandboxed walk worker and are unavailable without it. A confined `read` of a missing path looks for a suffix match only through that worker.
- `--confine --resume <id>` keeps the session confined when session memory is enabled or auto.
- A rejected opposite-scope `--resume <path>` no longer rewrites the transcript before it is refused.
- Autorouted task children of a confined session start instead of failing on the confinement guard.
- A confined shell command no longer creates or loads the shell snapshot outside the sandbox.
- A confined shell no longer reads the host `~/.gitconfig` or `~/.config/git`, or inherits the gjc process environment.
- The TUI `!` shortcut and SDK operator controls run in the confined shell sandbox, and `$` is refused, in a confined session.
- Cursor deletes in a confined session are checked against the root and go through the pinned walk.
- A confined task child no longer migrates or rewrites an unconfined legacy transcript it refuses to adopt.
- Confined `search` and `find` on macOS walk in a worker sandboxed to the session root, so a path swapped for an outside symlink after the check is not followed.
- Confined `ast_grep` and `ast_edit` on macOS run in the same sandboxed worker, so they neither read nor rewrite a file outside the session root through an in-root symlink.
- Confined `read` of images, converted documents, archives, and `:conflicts`, `vim` buffer loads, archive rewrites through `write`, `generate_image` input images, and `telegram_send` read and write through the pinned walk instead of reopening the checked path by name.
- SQLite reads and writes are refused in a confined session, because SQLite reopens the database by path outside the sandbox; `sqlite3` in the confined shell still works.
- `--confine` is refused on Windows and cannot be combined with `--worktree` or `--mode acp` on any platform. Launch rejects these combinations before creating a worktree or a session.
- A confined transcript whose long cwd pushes its scope past the session-list prefix is still listed as confined, so confined `--continue` and `--resume` find it.
- Confined `search` streams matches from the sandboxed worker as they are found instead of after the walk ends.
- Shell container directories a killed gjc process left in the temp directory are removed when the next process creates its own.
- A rejected sandbox profile in the confined walk worker reports the reason `sandbox_init` gave.
- A confined session offers only audited built-in tools. `bisect`, `browser`, `computer`, `debug`, `eval`, `github`, `irc`, `lsp`, `move_session`, `python`, `recipe`, `skill`, `skill_discovery`, `ssh`, and future tools are withheld, because they run host processes or reach state outside the root.
- `memory://`, `local://`, `issue://`, and `pr://` are refused in a confined session, and `rule://` serves only rules that a session confined to the same root loaded.
- A confined session can no longer write, delete, or create anything under `.gjc` at any depth, through file tools or the shell, so it cannot plant a symlink that redirects gjc's own state writes or forge project configuration.
- A confined launch ignores the project settings layer, project and ancestor rules, skills, prompt templates, slash commands, and task agents, and removes values the project `.env` supplied; it is refused when the project `.env` cannot be read in full.
- gjc no longer runs host git inside a confined root, where the model can change `.git/config`: the status line skips git status and the pull request lookup, isolated tasks are refused, the exit postmortem and prompt-deadline autosave skip git, and gjc's git helpers refuse any directory beneath a confined root. gjc also parses no `.git`, `HEAD`, or ref file there, so the status line shows no branch and a task's repository binding names only the root.
- A confined `bash` call with an outside working directory is refused before gjc checks whether that directory exists, and the tmux self-injection guard no longer runs host `tmux` for it.
- A git ref name read from `HEAD` or passed to gjc's ref lookups must be a `refs/` path without `..`, so a crafted `HEAD` cannot make gjc read a file outside the git directory.
- A confined session no longer scans the workspace tree or inlines `@file` mentions on the host, and its `read` and `write` no longer go through a client fs bridge, all of which opened paths by name outside the sandbox.
- A confined session can no longer move to another directory: `move_session` is withheld and `/move`, extension, and SDK moves are refused, because a move re-resolved the root from a name that a background job in the confined shell could swap for a symlink outside it.
- While a confined `edit` call streams in, the host no longer runs the generated-file pre-check, read-ahead, or early abort, which opened the model's path by name; the TUI edit preview reads through the pinned walk.
- A confined edit's existence, size, and generated-file checks and its patch reads go through the pinned walk, and confined edits no longer create cross-process `<path>.lock` files by name on the host.
- `/fresh-audit` is refused in a confined session, because its critic runs outside the confinement.
- A session host (SDK or ACP) refuses to resume or fork a confined transcript; resume it with `gjc --confine --resume`.
- A confined session can no longer create or change `bunfig.toml` at any depth, through file tools or the shell, and a source-run `--confine` launch is refused in a root that has one, because Bun runs the code it preloads on the host before a source-run gjc starts.
- A confined path through an outside symlink is refused with the same message whether or not its target exists: the lexical root check no longer follows the path, the realpath check reports `ENOTDIR`, `EACCES`, and other lookup errors as the escape, multi-path `search`/`find` no longer list an outside entry as skipped, and `read` picks between path spellings only beneath the root.
- In a confined session, `read`'s size check, the `search`/`find`/`ast_grep`/`ast_edit` base lookups, the `bash` working-directory check, patch deletes and directory creation, and the planning-phase workflow guard look paths up through the pinned walk instead of by name, and `bash` reports every working-directory failure with one message.
