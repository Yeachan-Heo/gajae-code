### Performance

- Eliminate redundant recursive clones, repeated `#resolveEntry` graph walks, per-entry `Map`/`ResidentBlobStores` allocations, and eager `Object.entries`/`Object.keys`/`Object.values` allocations in `SessionManager` context builds and resident/cold-spill tree walkers, while preserving snapshot isolation, kept-turn thinking invalidation, and observability counters.
