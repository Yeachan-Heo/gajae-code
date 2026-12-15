### Changed

- Selecting **Share the audit and continue here** after `/fresh-audit` now starts a response in the current session without another prompt. If automatic compaction drops the shared report before that response, the agent still receives the original report. Choosing **Continue without sharing** does not start a turn.
- When the main session advances during an audit, the result shows how many turns completed. Sharing updates the count and asks the agent to ignore findings that are already resolved or no longer apply.
