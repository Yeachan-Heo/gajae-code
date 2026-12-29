### Changed

- Replace `LRUCache` hot-path caches in `TUI` with bounded 2-generation maps (`BoundedGenerationalCache`), add ASCII fast paths for terminal normalization and key matching, add O(1) `KeybindingsManager.hasAnyMatch` and nested `Container`-aware viewport-anchor focus invalidation, cap `Editor` undo history at 200 entries, and release parsed `Markdown` AST references after streaming completes.
