### Fixed

- Keep sessions and their artifacts during `gjc gc --disk --prune` when the artifact directory contains namespace issuance, counter, shard, host checkpoint, binding or worker slot evidence, even if the transcript uses a supported legacy format. Offline legacy migration checks also refuse these directories. After interrupted cleanup, retain the transcript and task owner when an artifact quarantine cannot be ruled out.
- Match disk GC previews to managed artifact pruning when a transcript is renamed, a profile parent is an alias, or the original workspace is missing. A missing workspace no longer blocks ordinary cleanup in unrelated verified scopes.
