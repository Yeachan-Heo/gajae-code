### Fixed

- A provider refusal or provider safety stop during the compaction summary is now raised as a typed `SummarizationRefusedError` instead of a generic error, so the manual compaction fallback-model chain can recognize the deterministic refusal and move to the next candidate model (#8204).
- Refusal and safety-flag message labels are now matched as complete labels only, so an incidental error that merely begins with one of them (for example a truncated transport error starting with `Refusal (`) stays an ordinary failure instead of being classified as a deterministic refusal (#8204).
