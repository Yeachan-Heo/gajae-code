### Added

- Added `AgentPromptOptions.startRefusal`: a run refused before it starts. The queued batch it would consume is still dequeued and reported `not-started` with that error, which the call then throws, without a provider request.
