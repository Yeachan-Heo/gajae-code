### Fixed

- Keep sessions and their artifacts during `gjc gc --disk --prune` when the artifact directory contains namespace issuance, counter, shard, host checkpoint, binding or worker slot evidence, even if the transcript uses a supported legacy format. Offline legacy migration checks also refuse these directories.
