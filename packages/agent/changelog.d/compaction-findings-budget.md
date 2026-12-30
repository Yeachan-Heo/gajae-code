### Fixed

- Compaction summaries no longer fail when `Verified findings` exceed the model output budget: both summary prompts state the whole-summary and findings token limits (25% share for findings), and an over-budget summary drops the oldest findings entries with one omission note instead of throwing.
