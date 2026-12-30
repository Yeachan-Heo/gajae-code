### Fixed

- Auto-compaction no longer stops with `No available stored credential` after an account's usage-limit backoff becomes stale: a successful provider response or fresh usage report clears the recorded usage-limit block, a sole blocked account is tried once so the provider's real error can surface, and a genuinely paused account reports its pause cause, local reset time, and `/credential` or `/model` recovery actions (#8931).
- Mid-run auto-compaction failures shown as terminal assistant errors no longer also emit the same failure as a warning (#8931).
