### Changed

- Critic is now a general-purpose review agent capable of reviewing plans, code diffs/PRs, test suites, docs, and configs, rather than being plan-only. The re_review_ratchet rules remain scoped explicitly to consensus planning in ralplan, while critic's read-only review discipline applies across artifact types. Architect handles analysis/design; Critic is the adversarial verdict role.

### Fixed

- Ralplan review receipts are bound to the Planner/revision path, digest, and pass before join reconciliation, so a replayed prior-pass Critic cannot satisfy a newer same-pass join. Remote-backed internal URL schemes now honor the URL-read policy across search/find/ast consumers as well as read, and the local-only path guard allows Windows extended local drive paths while rejecting `\\?\UNC\...` shares.
- Ralplan recovers an interrupted review's existing artifact and receipt before spawning a fresh reviewer, preserving older-format reviews without spending another lane pass. Confined artifact replay no longer depends on `/proc/self/fd`, so macOS recovery works without weakening Linux path confinement.
- Task guidance lists Critic's optional inherited-context support, and unpacked agent definitions retain their fork-context policy.
- Bundled Critic reviews no longer expose the external web-search tool, preventing repository instructions from sending locally read data through search queries. The committed task-tool catalog now includes Critic's inherited-context support.
