### Fixed

- Choosing a DEFAULT model (with or without a reasoning level) in `/model` while a turn is running no longer leaves the selector frozen until the turn ends. The selector closes with a "queued until the agent is idle" status, and the change applies when the turn finishes, matching model-profile changes ([#8162](https://github.com/Yeachan-Heo/gajae-code/issues/8162)).
