### Fixed

- The `bash` tool description now states that commands must use bash syntax, even on Windows where the tool still runs a bash-compatible shell rather than PowerShell or cmd. Models no longer write `$env:VAR=…`, `Remove-Item`, or `dir /b` on their first attempt, which failed with `command not found` and cost an extra tool round-trip (#8072).
