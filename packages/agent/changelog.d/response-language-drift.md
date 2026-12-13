### Fixed

- Record the user's language in compaction, split-turn and handoff summaries, so the resumed agent keeps answering in it after the user's own messages have been summarized away.
- Merge a split turn that directly follows a compaction into the previous summary, so its goals and recorded user language survive and the stored summary stays one bounded summary. It used to be replaced by "No prior history."; compacting one long turn repeatedly no longer stacks a `Turn Context` section per compaction.
- Budget the previous summary together with the conversation in a summary-update request. An oversized stored summary, such as one stacked by earlier split-turn compactions, is cut head and tail to at most half the input budget instead of overflowing the request and failing compaction.
- Cap a summary request's output reserve at half of what the model window leaves after the prompt overhead. On a small window (for example 16k tokens) the default reserve left no input budget, so a summary update dropped both the previous summary and the conversation it was meant to summarize.
- Keep the previous summary's `User language:` line when that summary has to be cut to fit a summary-update request. A middle cut could drop it, and when the summarized turn holds no user text the update then lost the only record of the user's language.
