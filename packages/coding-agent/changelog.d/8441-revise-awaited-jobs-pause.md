### Fixed
- SDK `session.revise` no longer reports `revision_not_applied` when the revised turn launches a background job with `await:true` and stops to wait for it. The edit is in place and the session is idle, so the revision now returns as applied, as a prompt with the same turn already does; the job's result still starts its own turn on the revised branch (#8441).
