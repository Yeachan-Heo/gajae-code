### Fixed

- `BlobStore.put()` and `putSync()` reuse an already-valid content-addressed blob without opening it for writing, so an image message no longer fails with `EBUSY` on Windows when another process holds the existing blob open read-only.
- A pre-existing blob whose content does not match its SHA-256 name now raises `BlobCorruptError` from `put()`/`putSync()` instead of being silently overwritten.
- New blobs publish atomically through a no-replace rename when hard links are unavailable, pruning GC sweeps recover abandoned installer temp links and expired orphan leases before inventory (report-only inventory stays read-only), and a reused blob is protected by a GC-visible reuse lease and atomic claim so a pending session reference is not reclaimed; concurrent blob readers follow an outstanding claim so the payload stays readable during validation.
- Refreshing an existing reuse lease updates its timestamp without reopening it for writing, so another process holding the lease open read-only on Windows does not reintroduce `EBUSY`.
