# Changelog

## [Unreleased]

## [0.24.5] - 2027-01-02

## [0.24.4] - 2027-01-01

## [0.24.3] - 2026-12-30

## [0.24.2] - 2026-12-30

### Changed

- Replace root `@gajae-code/ai` barrel imports with direct subpath imports in database and parser modules so stats loading avoids pulling provider SDKs into startup graphs.

- Removed unreferenced database helper exports from `stats/src/db.ts`.

## [0.24.1] - 2026-12-26

## [0.24.0] - 2026-12-25

### Added

- Add `getInitialPrefixStats` (`packages/stats/src/db.ts`), `getInitialPrefixDashboardStats`, and `GET /api/stats/initial-prefix` to summarize first-request (`prefix_change = 'initial'`) input token sizes and warm-start rates (`cache_read_tokens > 0`) overall and by model.

## [0.23.4] - 2026-12-20

## [0.23.3] - 2026-12-19

## [0.23.2] - 2026-12-19

## [0.23.1] - 2026-12-19

## [0.23.0] - 2026-12-15

## [0.22.5] - 2026-12-07

## [0.22.4] - 2026-12-04

## [0.22.3] - 2026-11-28

## [0.22.2] - 2026-11-25

## [0.22.1] - 2026-11-24

## [0.22.0] - 2026-11-19

## [0.21.1] - 2026-11-17

## [0.21.0] - 2026-11-16

## [0.20.0] - 2026-11-08

## [0.19.3] - 2026-11-03

## [0.19.2] - 2026-10-29

## [0.19.1] - 2026-10-28

### Fixed

- Stats message rows drop credential shapes from provider error text before they are stored.

- Stats folder attribution reads the session header's recorded `cwd`, so sessions stored under the v2 managed `v2-<digest>` directories show their real project path in the `gjc stats` folder summary and dashboard instead of the opaque digest; existing databases re-parse sessions once to repair stored folder values.

- The Model Preference chart no longer drops or merges series when model names collide with reserved property names, provider-qualified labels, or the "Other" rollup.

- The stats dashboard treated `?range=constructor` and `?range=__proto__` as inherited `Object` members instead of unknown ranges, bypassing the documented 24-hour fallback and returning unfiltered stats. Unknown range names now always fall back to the last 24 hours.

## [0.19.0] - 2026-10-22

## [0.18.12] - 2026-10-16

### Fixed

- Flatten control characters in the stats console summary labels so a session model or folder cannot forge a row or emit a terminal escape.

## [0.18.11] - 2026-10-12

## [0.18.10] - 2026-10-12

## [0.18.9] - 2026-10-11

## [0.18.8] - 2026-10-08

### Fixed

- By-model stats charts keep a model label of `__proto__` in its own bucket instead of writing the shared object prototype.

## [0.18.7] - 2026-10-04

## [0.18.6] - 2026-10-03

## [0.18.5] - 2026-09-30

## [0.18.4] - 2026-09-30

## [0.18.3] - 2026-09-30

## [0.18.2] - 2026-09-30

### Fixed

- The stats dashboard API answers `400 Bad Request` for a malformed `?limit=` on `/api/stats/recent` and `/api/stats/errors`, and for a malformed `/api/request/:id`. Before, `limit=abc` failed with a 500 SQLite `datatype mismatch`, a negative limit returned every stored request because SQLite treats a negative `LIMIT` as unlimited, and an id such as `1abc` was read as `1`.

## [0.18.1] - 2026-09-29

## [0.18.0] - 2026-09-27

### Added

- Dashboard stats now include a `failures` report: the error+abort share of requests, time spent in failed requests, and the prompt tokens re-paid by requests that missed the cache entirely right after a failure in the same session. `gjc stats --summary` and `gjc-stats --sync` print it under "Provider Failures", so provider-failure cost can be compared across time windows (#5948).

## [0.17.7] - 2026-09-25

## [0.17.6] - 2026-09-24

## [0.17.5] - 2026-09-24

### Added

- Add default/executor/planner/architect/critic usage totals to the stats summary and JSON output, attributing existing persisted subagent identities and leaving legacy sessions without identity metadata as `unknown`.

## [0.17.4] - 2026-09-23

## [0.17.3] - 2026-09-22

### Fixed

- Preserve historical assistant session entries that omit `stopReason` when syncing `gjc stats`.

- Keep stats synchronization working when historical assistant entries contain partial cost data or malformed required metadata. Preserve finite recorded costs, estimate missing costs with existing catalog pricing, and skip malformed entries without changing source transcripts.
- Preserve recorded nonzero cost components with a zero total when reopening the stats database, and allow request-detail lookup past malformed JSONL entries.

## [0.17.2] - 2026-09-18

## [0.17.1] - 2026-09-17

## [0.17.0] - 2026-09-17

## [0.16.7] - 2026-09-13

## [0.16.6] - 2026-09-07

## [0.16.5] - 2026-09-07

## [0.16.4] - 2026-09-05

## [0.16.3] - 2026-09-04

## [0.16.2] - 2026-09-04

## [0.16.1] - 2026-09-03

## [0.16.0] - 2026-09-02

## [0.15.6] - 2026-08-30

## [0.15.5] - 2026-08-29

## [0.15.4] - 2026-08-29

## [0.15.3] - 2026-08-27

## [0.15.2] - 2026-08-25

## [0.15.1] - 2026-08-25

## [0.15.0] - 2026-08-22

## [0.14.2] - 2026-08-20

## [0.14.1] - 2026-08-18

## [0.14.0] - 2026-08-17

## [0.13.3] - 2026-08-15

## [0.13.2] - 2026-08-13

## [0.13.1] - 2026-08-11

## [0.12.21] - 2026-08-09

## [0.12.20] - 2026-08-09

## [0.12.19] - 2026-08-08

## [0.12.18] - 2026-08-08

## [0.12.17] - 2026-08-08

## [0.12.16] - 2026-08-08

## [0.12.15] - 2026-08-06

## [0.12.14] - 2026-08-06

## [0.12.13] - 2026-08-06

## [0.12.12] - 2026-08-05

## [0.12.11] - 2026-08-03

## [0.12.10] - 2026-08-03

## [0.12.8] - 2026-08-02

## [0.12.7] - 2026-07-31

## [0.12.6] - 2026-07-31

## [0.12.5] - 2026-07-30

## [0.12.4] - 2026-07-30

## [0.12.3] - 2026-07-30

## [0.12.2] - 2026-07-30

## [0.12.1] - 2026-07-29

## [0.11.8] - 2026-07-23

### Fixed

- Restricted the local dashboard API to its exact loopback authority and same-origin browser requests, with POST-only bounded session sync.

## [0.11.7] - 2026-07-22

### Fixed

- Compiled dashboard assets now remain in a validated in-memory archive map instead of being materialized in a predictable shared temporary cache.

## [0.5.1] - 2026-06-14

- Version aligned with the 0.5.1 monorepo release; no functional changes in this package.

## [0.5.0] - 2026-06-13

- Version aligned with the 0.5.0 monorepo release; no functional changes in this package.

## [0.4.5] - 2026-06-12

- Version aligned with the 0.4.5 monorepo release; no functional changes in this package.

## [0.4.4] - 2026-06-10

- Version aligned with the 0.4.4 monorepo release; no functional changes in this package.

## [0.4.0] - 2026-06-06

### Changed

- Refreshed stats package metadata for the GJC 0.4.0 release.

## [0.2.2] - 2026-05-31

### Changed

- Refreshed stats package metadata for the GJC 0.2.2 release.

## [0.2.1] - 2026-05-30

### Changed

- Refreshed stats package metadata for the GJC 0.2.1 release.

## [0.2.0] - 2026-05-28

### Changed

- Refreshed stats package metadata for the GJC 0.2.0 release.

## [0.1.3] - 2026-05-28

### Changed

- Released the current dev branch fixes with refreshed 0.1.3 package metadata.

## [0.1.2] - 2026-05-28

### Changed

- Updated package metadata for the Gajae Code npm publication.

## [0.1.1] - 2026-05-28

### Changed

- Bound the stats dashboard server explicitly to `127.0.0.1` so the local usage dashboard remains loopback-only by default.

## [15.1.6] - 2026-05-19

### Fixed

- Fixed `gjc stats` crashing on first session sync in published `gjc-{linux,darwin,windows}-*` binaries with `BuildMessage: ModuleNotFound resolving "./packages/stats/src/sync-worker.ts"`; the release build script now lists the stats sync, browser tab, and JS eval workers as explicit `--compile` entrypoints so Bun emits them into bunfs, matching the dev build script and the AGENTS.md worker spawn contract. ([#1150](https://github.com/can1357/gajae-code/issues/1150))

## [15.1.0] - 2026-05-15

### Fixed

- Fixed incremental `parseSessionFile(path, fromOffset)` losing the active service tier when resuming past a `service_tier_change` entry, so priority OpenAI replies appended after the offset are now credited with `premiumRequests: 1` (regression introduced by 13f59162e which stopped folding priority-tier into per-message premium counts)

## [15.0.1] - 2026-05-14
### Breaking Changes

- Raised the minimum required Bun version to >=1.3.14 in package metadata

### Changed

- Changed the "Premium Reqs" dashboard card to also include OpenAI priority service-tier requests (`serviceTier: "priority"`), counting each as 1 premium request alongside GitHub Copilot premium calls. Pre-existing sessions are backfilled on the next `gjc stats` run: a one-shot `premium_requests_priority_v1` sentinel wipes `file_offsets` so every session re-parses, and `insertMessageStats` now `UPSERT`s `premium_requests` (other columns untouched) using the `service_tier_change` entries already in the session log to retroactively credit priority traffic.

## [14.9.9] - 2026-05-12

### Added

- Added separate input-token and output-token totals to the overview dashboard cards.

### Fixed

- Fixed `gjc stats` in compiled binaries by using the serial sync path instead of spawning a raw file-asset worker that cannot import bundled parser code.
- Fixed behavior backfills after failed compiled-binary sync attempts by marking the backfill sentinel only after a successful full sync.

## [14.9.7] - 2026-05-12
### Breaking Changes

- Broke backward compatibility of behavior stats fields by replacing `yellingSentences`/`dramaRuns` with `yelling`/`anguish` and adding `negation`, `repetition`, `blame` in query result types and persisted `user_messages` schema

### Added

- Added `SyncOptions` to `syncAllSessions` with `onProgress` and `workers` to optionally show per-file sync progress and tune parser concurrency
- Added new frustration behavior metrics (`negation`, `repetition`, `blame`) plus a `frustration` aggregate in behavior charts, model tables, and summary cards

### Changed

- Changed sync ingestion to parse session files through a worker pool while applying parsed results and database writes on the main thread
- Changed behavior analysis to strip code blocks, XML/URLs, quoted lines, and placeholders before scoring and to suppress signals on long structured messages
- Changed dashboard metrics labels and totals to the new signal names, including replacing the old three-signal totals with `yelling`, `profanity`, `anguish`, and `frustration`
- Changed sync output to print a live terminal progress indicator while processing session files

### Fixed

- Fixed user-message attribution so assistant model/provider links are backfilled during incremental sync instead of being left unknown
- Fixed word-boundary regex handling in profanity detection so matching now works as intended in normal prose

## [14.9.5] - 2026-05-12

### Added

- Added time range selection options (1h, 24h, 7d, 30d, 90d, All) to the dashboard header and bound them to reloading statistics for the selected window
- Added a **Behavior** dashboard page that tracks user yelling (CAPS), profanity, and dramatic punctuation (`!!!` / `???`) per day, with by-model comparisons mirroring the cost page
- Added a per-model behavior table to the **Behavior** page mirroring the Models table: sortable rows of CAPS / profanity / drama hits per model with sparkline trend and an expandable per-model breakdown chart
- Added optional `range` query parameter support on stats endpoints to retrieve metrics scoped to a requested time window

### Changed

- Changed the Costs dashboard summary to report totals, average per day, and top model for the selected time range instead of a fixed 30-day window and removed the previous-30-day trend comparison
- Changed behavior metrics ingestion to compute yelling from user message sentence-level uppercase ratios, filtering out short uppercase fragments so the behavior data is attributed to messages more accurately
- Removed per-chart 14/30/90 day pickers on Costs and Behavior pages so every page obeys the single time-range selector in the header
- Changed dashboard and stats queries to return data from the selected time window instead of always using all-time aggregates
- Changed the default displayed range in the UI/API to last 24h
- Added support for returning all data when `range=all` is requested

### Fixed

- Fixed handling of unknown `range` values by falling back to the last 24h instead of returning unscoped data
- Fixed `gjc stats` failing to build the client on globally-installed installs by promoting `tailwindcss` from `devDependencies` to `dependencies` (the client build runs at runtime)

## [14.5.4] - 2026-04-28

### Fixed

- Fixed GPT cost reporting by deriving missing OpenAI code provider costs from the model catalog and backfilling existing zero-cost rows.

## [13.6.0] - 2026-03-03
### Fixed

- Include subtask session files in usage stats ([#250](https://github.com/can1357/gajae-code/issues/250))
