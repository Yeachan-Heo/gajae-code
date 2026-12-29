### Fixed

- Exact file and directory-tree deletion recheck the inode link count after hashing and immediately before truncation, so a hard link created while the payload is being digested is refused instead of sharing the retained file's emptied bytes. When a file-scrub refusal happens after the placeholder exchange, the original inode is restored only while the canonical placeholder is still current, preserving any concurrently published canonical successor so lock owners keep their record for recovery.
