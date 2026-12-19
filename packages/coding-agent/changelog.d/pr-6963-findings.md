### Bug Fixes

- migrate: Rewrite agent frontmatter when renaming protected roles to prevent shadowing of bundled agents
- migrate: Reject agents with unsupported-only tool restrictions instead of silently importing as unrestricted
- migrate: Preserve customized prompts and metadata during non-force legacy identity repairs, publish repairs atomically, and report persisted protected-role overrides even when their source is rejected. Invalid partial destinations require restoring the document or explicitly replacing it with `--force`.
- migrate: Reject empty legacy prompts and intervening destination edits during non-force repairs. Open the parent directory before publishing repairs and retry its durability barrier on already-repaired destinations.
- migrate: Publish new agent files atomically with no-clobber semantics, reject empty protected-agent retries, parse legacy repair metadata with the shared tab-normalizing frontmatter contract, and preserve POSIX ACLs across atomic agent replacements.
- migrate: Restrict legacy identity repair to the candidate's own protected role, treat strict-prefix legacy prompts as ambiguous and require `--force`, recover retained predecessors after interrupted replacement transactions, preserve native Windows DACLs and Darwin ACLs across atomic replacements, and re-sync directory durability on failed-create retries.
- migrate: Reject ambiguous legacy protected-role repairs when the persisted content no longer matches the complete current source, reconcile posix hex-PID scrubbed replacement quarantines before marker removal, and preserve Windows named data streams across atomic agent replacement.
- migrate: Publish staged agent files and transaction markers without hard links, durably flush marker publication and transaction cleanup barriers before retiring recovery state on Windows, and use a short destination-independent staging basename so long valid agent names migrate.
