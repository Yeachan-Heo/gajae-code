### Fixed

- Agent Hub hosted steer now reconciles the selected child after every pending send settles, including a rejected steer whose turn was replaced, preserving the draft instead of leaving the detail stale. An unconfirmed steer stays bound to its original turn with its warning visible across turn replacement, session switches and Hub reopen; retrying reconciles the same request identity against that turn, while `x`/`Ctrl+X` explicitly abandons it before a new request. Reselecting an already selected hosted child reattaches a lost detail.
