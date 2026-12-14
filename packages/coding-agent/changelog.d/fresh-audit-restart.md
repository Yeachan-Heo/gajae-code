### Added

- After `/fresh-audit` in a saved interactive session, choose **Restart from audit** to start a clean session with the audited user requests, their images and a local copy of the audit. No verdict automatically starts a session. An `INSUFFICIENT_EVIDENCE` verdict or a live `ralplan` or `ultragoal` workflow blocks restart. No workflow is retired.
- SDK hosts can explicitly call `restartFromAuditArtifact(session, artifact?)` for a saved audit (latest on the current branch by default), or `restartFromAudit(session, record, artifact)` for a displayed result. A cancelled switch returns `undefined`. If delivery is uncertain, inspect the successor before retrying. Later audits distinguish verified carried requests from missing or unverifiable seeds.
