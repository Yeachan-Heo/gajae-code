### Fixed

- The `bash` tool description now states that local commands must use bash syntax, even on Windows where the local shell is bash-compatible rather than PowerShell or cmd, and notes that only local PTY calls with a configured `shellPath` or an ACP client terminal run commands in that shell instead; local non-PTY calls always use the embedded bash-mode shell. Models no longer write `$env:VAR=…`, `Remove-Item`, or `dir /b` on their first attempt, which failed with `command not found` and cost an extra tool round-trip (#8072).
