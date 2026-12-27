### Changed

- Reduced startup graph weight by splitting lightweight helper modules out of heavier startup barrels, reading the embedded `CHANGELOG.md` asynchronously through `Bun.file()`, and avoiding redundant provider/catalog helper imports.
- Eliminated redundant full-catalog model cloning in `ModelRegistry.#finalizeModels` and empty-merge allocations.
- Connected TUI Markdown/GIF LRU cache shedding to memory-pressure GC via `registerMemoryPressureCacheClearer`.
