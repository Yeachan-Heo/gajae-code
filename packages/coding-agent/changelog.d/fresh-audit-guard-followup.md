### Fixed

- `/fresh-audit` keeps a property named `__proto__` in tool arguments and in the masked critic output instead of dropping it.
- The `/fresh-audit` critic's `find` accepts backslash-separated workspace paths. The guard confines the forward-slash spelling that `find` walks, and still refuses paths that climb out of the workspace or name a network share.
- `/fresh-audit` keeps directly user-invoked skill commands, their arguments, and their referenced images as request evidence without including generated skill prompts. Skill chains started by the model do not count as user requests. Older skill entries lack invocation provenance and are not treated as user requests.
