### Fixed

- Keep a pinned `/fresh-audit` critic on the requested model during forced compaction, even when summarization fails. Unpinned sessions can still use their configured compaction fallback models.
