### Fixed

- Tool progress updates produced after the originating run stream ended are now published through `AgentLoopConfig.onLateToolUpdate` instead of being dropped. Background jobs retain their update callback past `agent_end`, so final completion, failure, and cancellation states now reach session listeners and transcript cards.
