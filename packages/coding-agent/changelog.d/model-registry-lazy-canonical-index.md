### Performance

- Deferred `ModelRegistry` canonical model index construction (`buildCanonicalModelIndex`) until the first canonical lookup instead of eagerly rebuilding on construction and every catalog mutation.
