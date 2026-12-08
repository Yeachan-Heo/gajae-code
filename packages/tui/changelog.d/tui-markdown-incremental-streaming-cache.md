### Performance

- Added an instance-local incremental block prefix cache to `Markdown` while streaming so completed top-level blocks separated by blank lines are frozen and reused across append-only updates, turning streaming markdown lexing, rendering, and wrapping from `O(message length)` per tick to `O(active tail block)` while remaining bit-for-bit identical to full renders (including viewport anchors, copy annotations, and retroactive reference link definitions).
