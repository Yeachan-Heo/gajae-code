### Added
- Terminal SDK `turn.abort` accepts optional `expectedTurnId` and `expectedHoldGeneration` conditions. When either no longer matches at effect admission, the abort returns `turn: "no_effect"` / `terminal: "terminal_no_effect"` and leaves the current turn running.
