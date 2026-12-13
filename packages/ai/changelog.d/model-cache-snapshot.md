### Added

- Added bounded, cancellable, in-memory model-cache snapshots for offline preflight consumers. Snapshot reads never open SQLite on the source path or migrate its schema; active journals and unsupported schemas return explicit unavailable results.
