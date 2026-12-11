### Fixed

- Record the user's language in compaction, split-turn and handoff summaries, so the resumed agent keeps answering in it after the user's own messages have been summarized away.
- Merge a split turn that directly follows a compaction into the previous summary, so its goals and recorded user language survive and the stored summary stays one bounded summary. It used to be replaced by "No prior history."; compacting one long turn repeatedly no longer stacks a `Turn Context` section per compaction.
