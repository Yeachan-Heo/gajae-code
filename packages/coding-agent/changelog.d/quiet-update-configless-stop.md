### Fixed

- `gjc update` now prints its one-line stopped-daemon notice when a live Telegram, Discord, or Slack daemon is stopped after its provider configuration was removed. Stopping nothing remains silent, and daemon stop results carry the structured `stoppedOwner` provenance used for this classification.
