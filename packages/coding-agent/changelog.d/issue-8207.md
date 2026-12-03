### Fixed

- Classify `session.close` refusals per call site to distinguish pre-dispatch (not-sent) from post-dispatch failures. The idle-fenced close, owner-takes-a-close before dispatch, and malformed-endpoint failures are now correctly marked as `pre-send` proofs. The endpoint-rejected-after-dispatch, client-control-error, and owner-closes-in-place-after-dispatch failures correctly report `unknown` proof.
