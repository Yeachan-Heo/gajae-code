### Changed

- Selecting **Share the audit and continue here** after `/fresh-audit` starts a response without another prompt. The report is marked as untrusted advice and stays available across compaction, including when you resume an unfinished tool loop. Reopening the session does not itself request another review. Choosing **Continue without sharing** does not start a turn.
- When the main session advances during an audit, the result shows how many turns completed. Sharing updates the count and asks the agent to ignore findings that are already resolved or no longer apply.
