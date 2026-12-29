### Fixed

- `BlobStore.put()` and `putSync()` reuse an already-valid content-addressed blob without opening it for writing, so an image message no longer fails with `EBUSY` on Windows when another process holds the existing blob open read-only.
- A pre-existing blob whose content does not match its SHA-256 name now raises `BlobCorruptError` from `put()`/`putSync()` instead of being silently overwritten.
