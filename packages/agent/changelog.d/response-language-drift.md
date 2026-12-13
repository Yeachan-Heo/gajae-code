### Fixed

- Record the user's language in compaction, split-turn and handoff summaries, so the resumed agent keeps answering in it after the user's own messages have been summarized away.
- Keep the previous summary as the history of a split turn with no new history, instead of replacing it with "No prior history.", so its goals and recorded user language survive.
