### Performance

- Replaced per-delta full-message string concatenation in `AssistantMessageComponent.#visibleContentSignature()` with a structural `VisibleContentSnapshot` and per-block cached thinking-repetition elision (`#processedThinkingCache`), avoiding `O(message length)` string allocations and redundant `elideRunawayThinkingRepetition` regex scans on unchanged blocks during streaming updates.
