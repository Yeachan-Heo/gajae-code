### Changed

- `/fresh-audit` can now return `INSUFFICIENT_EVIDENCE` with a missing fact and a clarifying question instead of guessing. The critic distinguishes user constraints from worker choices and considers improving outcomes before recommending a pivot.
- SDK: `FreshAuditVerdictToken` gains `INSUFFICIENT_EVIDENCE`. New yields parsed by `parseFreshAuditVerdict` require `missing_fact` and `clarifying_question` for that verdict. `ITERATE` and `REJECT` require `alternative_strategy`, `reversible_comparison` and `stop_condition`. Other verdicts use an empty strategy. Leave inapplicable optional fields absent or empty. Invalid results after masking are not published. Existing v1 records remain readable.
