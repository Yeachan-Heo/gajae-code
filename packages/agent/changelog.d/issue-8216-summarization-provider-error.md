### Added

- Compaction, turn-prefix and handoff summarization failures now throw `SummarizationProviderError`, which keeps the existing `<stage> failed: <reason>` message and also carries the provider-reported `errorStatus` and the revalidated `providerDiagnostic` (#8216).
