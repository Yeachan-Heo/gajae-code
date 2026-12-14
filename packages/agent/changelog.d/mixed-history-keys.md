### Changed

- Reduce per-turn serialization for single text blocks and tool results. Avoid allocating a normalized message array when the provider requires no changes.
