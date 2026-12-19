### Added

- Autoresearch asks only when a live answer channel is available, pauses its matching goal for the post-verdict handoff, records non-interactive assumptions, and advertises `--assumption` only on supported intake/write commands.
- Conclusive autoresearch artifacts retire after a successful canonical handoff, without masking an already-dispatched handoff if cleanup fails.
- Same-mission autoresearch rewrites retain critic and verdict identity; passive workflow-gate observers no longer qualify as answer channels.
- Autoresearch handoffs bind Ralplan to plan-only or explicit-approval admission, overriding automatic execution handoff for that run.
- Clearing a bounded Ralplan run expires its execution boundary so a later seed starts a fresh run.
- Conclusive legacy autoresearch handoffs without mission identity surface cleanup failure and block successor intake until explicit clear.
- Artifact-only crash-gap repair preserves a bounded Ralplan run's execution boundary without enabling automatic handoff.
- Verdict-handoff Ask selections are recorded in trusted mission state and carried through the autoresearch-to-Ralplan handoff; conflicting or missing boundaries are rejected before final admission.
- Same-slug conclusive autoresearch intake and slugless legacy conclusive receipts require explicit clear before reuse, and interrupted retirement recovers dotted-prefix mission slugs.
- Slugless base-era conclusive verdicts stay handoff-conclusive across generation upgrades, and every conclusive autoresearch handoff requires a persisted post-verdict choice authorizing the requested target before dispatch.
