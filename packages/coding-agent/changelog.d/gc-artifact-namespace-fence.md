### Fixed

- Keep sessions and their artifacts during `gjc gc --disk --prune` when the artifact directory contains namespace issuance, counter or shard evidence, even if the transcript uses a supported legacy format. After interrupted cleanup, retain the transcript and task owner when an artifact quarantine cannot be ruled out.
