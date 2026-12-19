### Fixed

- A provider refusal or provider safety stop during the compaction summary is now raised as a typed `SummarizationRefusedError` instead of a generic error, so the manual compaction fallback-model chain can recognize the deterministic refusal and move to the next candidate model (#8204).
- Refusal and safety-flag message labels are now matched as complete labels only, so an incidental error that merely begins with one of them (for example a truncated transport error starting with `Refusal (`) stays an ordinary failure instead of being classified as a deterministic refusal (#8204).
- When one of the two concurrent split-turn summaries fails, `compact()` now aborts the other summary request and waits for it to settle before rejecting, so a caller that moves on to another candidate model or retries never overlaps a request from the failed attempt (#8204).
- Summarization refusal classification now requires the first-party adapter's authenticated provider-safety-stop provenance before either `errorKind` or legacy refusal labels can advance the fallback candidate chain, so unauthenticated custom-provider labels remain ordinary failures.
