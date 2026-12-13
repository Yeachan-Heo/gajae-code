### Fixed

- The `/resume` session picker no longer rebuilds each session's search text on every keystroke, so filtering stays responsive with many sessions while keeping fuzzy and multi-token matches.
- Search text is cached lazily with a per-entry size limit and refreshed when metadata changes. Queries matching more than 1,000 sessions retain every match in stable starred-first order without fuzzy scoring; smaller result sets retain fuzzy ranking.
