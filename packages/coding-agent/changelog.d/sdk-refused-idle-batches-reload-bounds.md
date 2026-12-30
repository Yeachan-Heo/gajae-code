### Fixed

- Background side turns revalidate the active credential after asynchronous message preparation, so a credential changed during preparation is used by the provider request instead of the earlier key.
- Refused idle yield batches for ordinary, mixed and awaited results are retried once and then reported durably instead of being dropped silently.
- A provider configuration commit reload stops waiting with an actionable error when a held saved-model restore or dispatch lease stalls, or when the wait is cancelled, without publishing over the live lease.
