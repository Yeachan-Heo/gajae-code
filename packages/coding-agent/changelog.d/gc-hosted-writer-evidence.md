### Fixed

- Keep sessions and their artifacts during `gjc gc --disk --prune` also when the artifact directory contains host checkpoint, binding or worker slot evidence. Offline legacy migration checks refuse these directories.
