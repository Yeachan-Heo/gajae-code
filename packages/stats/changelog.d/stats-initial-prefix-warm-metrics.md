### Added

- Add `getInitialPrefixStats` (`packages/stats/src/db.ts`), `getInitialPrefixDashboardStats`, and `GET /api/stats/initial-prefix` to summarize first-request (`prefix_change = 'initial'`) input token sizes and warm-start rates (`cache_read_tokens > 0`) overall and by model.
