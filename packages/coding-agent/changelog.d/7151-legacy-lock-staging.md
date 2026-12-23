### Fixed

- Recover matching orphaned staging-removal transitions without bypassing their remover ownership records, and make GC dry-run classification retain host-qualified `.removing` entries blocked by a live, foreign, malformed, or mismatched receipt just as pruning does. Hostless legacy UUID staging directories remain fail-closed unless a well-formed persisted owner record matches the current or previous local host; unsubstantiated hostless entries are skipped by the opportunistic acquisition reaper without consuming its cleanup budget or probing their pids. (#7151)
