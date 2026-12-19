### Added

- Embedders can use `AgentSession.canReleaseDependenciesAfterDisposeFailure(error)` after `awaitDisposeCompletion()` rejects to distinguish a fully retired session with an unsaved over-limit transcript from an incomplete teardown. Disposal still rejects, and the failure does not authorize transcript deletion.
