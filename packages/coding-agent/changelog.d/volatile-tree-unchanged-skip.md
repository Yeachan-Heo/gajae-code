### Fixed

- The workspace tree in the per-turn volatile project context is no longer re-embedded every time the 30-second rescan fires. A rescan whose files, sizes, and modification times match the newest tree still in context now leaves the tree out, because the only difference was the relative-age column moving with the clock. Long sessions previously gained another copy of the tree (often 1–2k tokens) on most turns until compaction.
