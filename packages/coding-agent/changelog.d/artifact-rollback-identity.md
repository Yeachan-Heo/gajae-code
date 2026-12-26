### Fixed

- Staged artifact rollback now refuses to delete a replacement file, even when the replacement has the same name and bytes as the published output. Path-backed staged commits require atomic no-replace file rename. If the filesystem rejects it, move the session to a supporting filesystem. Ordinary saves still support hard-link publication. If a rename may have committed without a verifiable receipt, the error identifies the file for reconciliation instead of deleting it by name.
