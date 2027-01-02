### Changed

- Opening a saved artifact by ID no longer gets slower as a session collects more files. Artifacts saved by earlier versions stay readable.
- When an artifact is saved successfully and its claim and payload paths fit within filesystem limits, its ID claim file (`.artifact-id-<id>`) now contains the artifact's filename instead of being empty. Claim files that already exist, IDs reserved without a filename, and saves whose artifact filename or publication path cannot fit stay empty.
