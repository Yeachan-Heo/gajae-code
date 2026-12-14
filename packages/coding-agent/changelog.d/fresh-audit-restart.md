### Added

- After `/fresh-audit` in a saved interactive session, choose **Restart from audit** to start a clean session with the audited user requests, their images and a local copy of the audit. No verdict automatically starts a session. An `INSUFFICIENT_EVIDENCE` verdict or a live `ralplan` or `ultragoal` workflow blocks restart. No workflow is retired.
- SDK hosts can explicitly call `restartFromAuditArtifact(session, artifact?)` for a saved audit (latest on the current branch by default), or `restartFromAudit(session, record, artifact)` for a displayed result. A cancelled switch returns `undefined`. If delivery is uncertain, inspect the successor before retrying. Later audits distinguish verified carried requests from missing or unverifiable seeds.
- Restart checks the saved audit against current masking rules before copying it. If its fields would need masking, run a fresh audit instead. Restart carries the bounded, masked requests without expanding secrets. The receipt binds the saved successor, request details, displayed text and image bytes to the same trusted agent profile, including after a workspace move. A seed without valid proof is omitted from restored model history and cannot supply verified requests to a later audit. Unrelated forks cannot inherit that proof. SDK hosts must keep the profile under their own control.

### Changed

- `extractUserRequests(entries, redact?, recordedSeeds?)` returns `pendingImages` as tagged inline payloads or carried references for `resolveUserRequestImages`. The `fresh-audit-restart` custom message type is reserved for the restart transition. A recorded request can have `carried: true`; `userRequests.unverifiedSeeds` counts omitted, unverifiable seed messages.
