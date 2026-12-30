### Fixes
- Require an atomic no-replace rename when creating the offline artifact counter on Linux through a retained root. Unsupported filesystems now reject creation rather than risking a second link if the process stops during publication.
