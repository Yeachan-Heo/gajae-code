### Bug Fixes

- migrate: Rewrite agent frontmatter when renaming protected roles to prevent shadowing of bundled agents
- migrate: Reject agents with unsupported-only tool restrictions instead of silently importing as unrestricted
- migrate: Preserve customized prompts and metadata during non-force legacy identity repairs, publish repairs atomically, and report persisted protected-role overrides even when their source is rejected. Invalid partial destinations require restoring the document or explicitly replacing it with `--force`.
- migrate: Reject empty legacy prompts and intervening destination edits during non-force repairs. Open the parent directory before publishing repairs and retry its durability barrier on already-repaired destinations.
