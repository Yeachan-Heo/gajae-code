### Fixed

- External Codex `UserPromptSubmit` hooks now honor the session's `GJC_SKIP_PROJECT_SETTINGS` policy when seeding workflow state, so isolated SDK sessions resolve the deep-interview threshold from the profile instead of project config (#8911).
- Deep-interview spec-write handoffs now forward `skipProjectSettings` to ralplan seeding (#8911).
