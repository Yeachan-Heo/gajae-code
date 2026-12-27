### Fixed

- Staged artifact rollback now refuses to delete a replacement file, even when the replacement has the same name and bytes as the published output. When file rename flags are unavailable, path-backed staged commits on Linux and macOS can use hard-link publication after verifying the final single-link file. If publication may have committed without a verifiable receipt, the error identifies the file for reconciliation instead of deleting it by name.
