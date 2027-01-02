### Security

- Persist payload-bearing host-authoritative stop recovery receipts and per-session publication indexes outside `.gjc/` so deleting, tampering with, or replaying workspace `human-cancellation.json` or `stopped-history.json` markers cannot clear a committed human Ultragoal stop.

### Fixed

- Avoid creating empty `.gjc/sessions/<id>/ultragoal/` directories when `clearStoppedHistoryFence` runs on unstopped sessions by checking the host recovery index before acquiring the workflow state lock.
