### Fixed

- Passive profile availability now keeps a models.yml literal `apiKey` when a runtime provider env overlay is unset, and reads live env presence without resetting in-flight model discovery.
