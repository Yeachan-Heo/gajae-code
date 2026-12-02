### Fixed

- A remote `turn.steer` that the session cannot admit into a running turn (no run is live, or the run ends before taking it) and that then starts a run of its own is now an SDK run, like a queued `turn.prompt`. `AgentSession.isSdkRunActive` reads true for it, and its `agent_start`/`agent_end` frames carry the steer's `commandId`/`turnId`. Before, that run had no SDK correlation and read as local. A steer admitted into a running turn joins it as before, without taking over its SDK correlation.
