### Added

- Edit global role and image model fallback chains, cycle order and compaction thresholds from Model defaults without replacing session overrides.

### Fixed

- Show Session status for conversations discovered in the terminal's shared store, including those whose catalog and transcript IDs match.
- Use the bundled CLI release version for the app and its disk image.
- Require explicit confirmation to replace the current context through the Host command interface. Typing `/clear` in the composer still starts a separate conversation.

- Preserve restrictive Devin and Antigravity permission settings when preparing the desktop Host environment, and retain custom provider IDs containing dots and underscores.
- Respect the SDK's restored model and profile, show model fallback warnings, and use the live busy prompt mode when sending during a turn.
- Offer Stop for a queued awaited result without dropping unrelated notifications or job completions, explain what Release discards, and keep activity and Stop requests bound to the reopened conversation's current writer.
- Report omitted, withheld and truncated changes in Review, and let users select individual files even when redacted paths look identical.
