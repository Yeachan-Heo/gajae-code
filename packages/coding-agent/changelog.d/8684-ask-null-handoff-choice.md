### Fixed

- AskTool accepts strict-provider `null` optional option fields by normalizing `handoff_choice` alongside `is_approval_option`, so round-trip validation no longer rejects the wire payload.
