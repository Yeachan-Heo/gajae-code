### Fixed

- SDK provider setup (`provider.endpoint.set`, `provider.preset.add`, `provider.custom.add`) no longer reports `catalogRefreshed: true` for a descriptor-discovered provider (LM Studio, oMLX, Rapid-MLX and others) whose fetch from the configured address failed but which still lists cached models: that is now `catalogStatus: "stale"`, and a failed fetch with nothing listed is `unreachable` rather than `empty` (#8221).
