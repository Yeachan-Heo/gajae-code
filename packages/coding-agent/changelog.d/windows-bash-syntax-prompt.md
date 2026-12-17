### Fixed

- The `bash` tool description now states that local commands must use bash syntax, even on Windows where the local shell is bash-compatible rather than PowerShell or cmd, and notes that a custom `shellPath` or an ACP client terminal runs commands in that shell instead. Models no longer write `$env:VAR=…`, `Remove-Item`, or `dir /b` on their first attempt, which failed with `command not found` and cost an extra tool round-trip (#8072).
