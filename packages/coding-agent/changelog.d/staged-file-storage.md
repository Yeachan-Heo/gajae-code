### Fixed

- Staged sessions now require `FileSessionStorage` so the transcript header and later entries go to the same file. Ordinary sessions still support in-memory storage.
