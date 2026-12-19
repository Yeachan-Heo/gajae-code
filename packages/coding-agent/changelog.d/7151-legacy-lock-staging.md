### Fixed

- Recover matching orphaned staging-removal transitions without bypassing their remover ownership records, and make GC dry-run classification retain host-qualified `.removing` entries blocked by a live, foreign, malformed, or mismatched receipt just as pruning does. Hostless legacy UUID staging directories without host provenance remain fail-closed. (#7151)
