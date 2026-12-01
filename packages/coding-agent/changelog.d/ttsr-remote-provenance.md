### Fixed

- `AgentSession.isSdkRunActive` stays true when a TTSR rule interrupts a run that a remote client's steer joined, and the session resumes it. Before, the resume read as local when the run had no SDK token of its own, such as a run the embedding started.
