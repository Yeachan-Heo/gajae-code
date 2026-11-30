### Fixed

- Ralplan and deep-interview execution approval no longer depends on the English option label. An approval `ask` option marked `is_approval_option: true` records approval even when the model writes the label in the user's language. Before, a translated label was rejected and the ultragoal handoff failed (#8145).
