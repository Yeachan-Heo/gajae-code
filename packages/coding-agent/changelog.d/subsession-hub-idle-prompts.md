### Added

- Agent Hub’s `i` composer now accepts a fresh prompt for an idle open hosted GJC child (`Prompt <name> · GJC · idle`) in addition to steering a running turn. Idle hosted rows show `Finished · prompt available`; the composer is single-flight, keeps per-target drafts across tab switches and resizes, reconciles ambiguous deliveries by request identity, and reports rejected or unavailable targets inline without falling back to the main editor.

### Fixed

- Agent Hub hosted GJC rows now derive closing, closed, and uncertain display states from host state instead of preferring a cached turn result after the child leaves the open state.
- Hosted idle prompts now carry an atomic idle-admission fence, so a child turn that becomes active after the UI check rejects the prompt and retains the draft instead of queueing it as steering.
