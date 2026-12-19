### Fixed
- A session no longer keeps reporting that it awaits background jobs (`isAwaitingJobs`) after an abort that lands between an awaited job's end and the turn its result starts. The abort drops that queued result, so nothing is left to wait for; before, the report stayed set until the next prompt.
