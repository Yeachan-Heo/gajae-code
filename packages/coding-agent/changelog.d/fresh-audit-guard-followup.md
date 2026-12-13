### Fixed

- `/fresh-audit` keeps a property named `__proto__` in tool arguments and in the masked critic output instead of dropping it.
- The `/fresh-audit` critic's `find` accepts backslash-separated workspace paths. The guard confines the forward-slash spelling that `find` walks, and still refuses paths that climb out of the workspace or name a network share.
- `/fresh-audit` includes explicit user skill commands, their cleaned arguments and referenced images without generated skill prompts. `CustomMessageEntry.skillInvocation` records `explicit-user-v1` for these requests. Model-initiated chains and older entries without this marker do not count as user requests. Skills still run when a TUI input hook rewrites the command or a hook replaces its referenced images, but the audit excludes the changed request.
