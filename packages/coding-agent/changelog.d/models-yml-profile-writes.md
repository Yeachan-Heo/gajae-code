### Fixed

- Saving, renaming or deleting a custom model profile while provider setup (`gjc setup provider`, the custom-provider wizard) writes `models.yml` no longer loses one of the two changes: profile edits now take the same `models.yml` lock and re-read the file inside it, and provider setup writes into the file as it is after its checks. If the lock stays held, a profile edit reports "Model settings are being saved; try again in a moment." A relative models path still works for profile edits: it is resolved against the current directory, as before.
- `gjc setup provider --models-path` accepts a relative path, resolved against the current directory, instead of failing with "filePath must be a non-empty absolute path".
