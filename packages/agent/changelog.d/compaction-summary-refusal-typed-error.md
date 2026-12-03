### Fixed

- A provider refusal or provider safety stop during the compaction summary is now raised as a typed `SummarizationRefusedError` instead of a generic error, so the manual compaction fallback-model chain can recognize the deterministic refusal and move to the next candidate model (#8204).
