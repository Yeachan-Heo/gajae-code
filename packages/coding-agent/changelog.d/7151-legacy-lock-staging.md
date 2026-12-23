### Fixed

- Recover matching orphaned staging-removal transitions without bypassing their remover ownership records, and make GC dry-run classification retain host-qualified `.removing` entries blocked by a live, foreign, malformed, or mismatched receipt just as pruning does. Hostless legacy UUID staging directories remain fail-closed unless a well-formed persisted owner record matches the current or previous local host; unverified entries count toward the rotating 64-entry batch but never trigger a PID check or removal. (#7151)
