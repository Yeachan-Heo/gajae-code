### Fixed

- Show prompts waiting for a model switch in the existing editable queue immediately. Send-now steers the selected pending prompt into the current run; other prompts still wait for the selected model. Cancelling before acceptance restores unsent text without replacing a newer draft, and busy `.` / `c` shortcuts now give feedback (#8340).
- Preserve image attachments when an idle prompt is cancelled behind a model switch, restoring the unsent prompt alongside newer text or image drafts with distinct image references.
