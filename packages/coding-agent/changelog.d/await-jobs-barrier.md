### Added
- Async bash, monitors, and individual task items accept opt-in `await:true`: all awaited jobs settle before one result-driven wake, while autonomous goal/todo reminders and continuation timers stay parked. User input remains available; unsupported hosts reject the option.
- Result admission retries at most once immediately; permanent refusal surfaces job-specific diagnostics and retains outcomes for the next user turn without a retry loop. Formatting failures retain bounded original outcomes with diagnostics.

### Fixed
- ACP v1 holds the originating prompt through awaited results and continuation, suspends prompt deadlines while waiting, and permits cancel or prompt replacement without cancelling turn-scoped background jobs. Print/JSON also waits through the continuation instead of disposing pending jobs.
- Background notifications no longer renew exhausted todo reminder budgets. Only genuine user input or changed todo state resets the budget.
- Job polling guidance now describes its configurable any-completion observation window and recommends launch-time awaiting instead of repeated polling for dependencies.
