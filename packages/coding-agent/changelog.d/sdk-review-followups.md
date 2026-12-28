### Fixed

- SDK prompt revision projection now builds one parent-to-children map per snapshot instead of scanning all entries at every branch step.
- Embedded SDK forks accept `managed: false` or `managed: undefined` with an explicit directory, and report staged publication failures that did not commit as retryable instead of an unknown outcome.
