### Fixed

- Avoid scanning the entire session or artifact directory before every managed save. Replacement cleanup receipts now reconcile through a bounded per-parent pending-work lookup while preserving crash recovery, receipt limits, and existing or older-version receipt discovery.
