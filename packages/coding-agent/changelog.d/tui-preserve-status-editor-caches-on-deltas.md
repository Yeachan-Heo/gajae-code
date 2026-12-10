### Performance

- Preserved `StatusLineComponent` git branch TTL, scalar-snapshot row cache, and `Editor` layout cache across streaming `message_update` and `tool_execution_update` deltas by skipping full git-cache invalidation on delta events, guarding redundant `editor.setTopBorder(undefined)` calls, and checking scalar status inputs before rebuilding status segments.
