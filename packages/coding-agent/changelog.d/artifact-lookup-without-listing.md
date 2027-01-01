### Changed

- Opening a saved artifact by ID no longer gets slower as a session collects more files. Artifacts saved by earlier versions stay readable.
- ID claim files (`.artifact-id-<id>`) in the artifact directory now contain the artifact's filename instead of being empty.
