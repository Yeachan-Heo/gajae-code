### Fixed

- Exact file and directory-tree deletion recheck the inode link count after hashing and immediately before truncation, so a hard link created while the payload is being digested is refused instead of sharing the retained file's emptied bytes. When a file-scrub refusal happens after the placeholder exchange, the original inode is restored over the proven placeholder so lock owners keep their canonical record for recovery.
