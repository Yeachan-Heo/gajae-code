### Fixed

- Keep a pinned `/fresh-audit` critic on the requested model during forced compaction, even when summarization fails. Unpinned sessions can still use their configured compaction fallback models.
- Disable context promotion for `blockImages` children so an overflow cannot send masked `/fresh-audit` evidence to a promotion target, even without `--model`.
