### Fixed

- The `ooo` interview bridge from the current example resets when the session actually changes, from its lifecycle events, instead of guessing from input text. A cleared context resets it in every form: `/clear` in any spelling, such as `/clear:`, and an SDK or remote clear, which previously left a pending interview answer able to restore the interview, and a clear that took effect although saving it then reported an error. Input GJC sends as a prompt, such as `/clear note` or a `/clear` sent with the queued follow-up shortcut, and a refused clear no longer reset the interview.
- Bridge files installed from an earlier example keep resetting on `/clear`, and now also on `/clear:` and `/quit`, but no longer on `/clear note`. They still reset on a `/clear` sent with the queued follow-up shortcut and miss SDK and remote clears; reinstall the example for resets that follow exactly what the session did.
- An interview call that the `ooo` bridge cancels because of a reset no longer shows an error notice; real MCP failures still do.

### Changed

- The example `ooo` bridge extension creates the bridge with `resetOn: "lifecycle"` and also registers `session_context_clear` and `session_shutdown`.
- The `ooo` bridge install instructions publish the SHA-256 of that example and leave its `dev` commit as a placeholder until the example merges; the earlier pin is labelled as the legacy example, now pinned at a `dev` commit with the same file. The extension examples README links to those instructions instead of repeating the old pin.
