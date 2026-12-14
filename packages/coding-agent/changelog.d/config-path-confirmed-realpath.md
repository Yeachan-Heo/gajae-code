### Fixed
- Settings saves retry path resolution when another save makes the file appear absent or gives it a temporary name. If the target cannot be confirmed in 128 attempts, the save stops with `EAGAIN` instead of using an unchecked path. This can also happen when a symlink points to a file with multiple hard links.
