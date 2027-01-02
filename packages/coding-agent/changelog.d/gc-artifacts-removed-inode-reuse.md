### Fixed

- Disk GC no longer treats a new directory that reuses an `artifacts_removed` artifact root's inode as a displaced retirement tree, so orphaned session retirement journals stay visible to GC reports.
