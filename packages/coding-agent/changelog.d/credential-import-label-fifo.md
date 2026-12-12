### Fixed

- SDK credential import and account controls no longer label a candidate or an account with that credential's own token when another tool's file put the token in its email or account-id field; the generic label is shown instead (#8195).
- A Claude or Codex credential source that is a FIFO, socket or other special file no longer stalls `auth.import.discover` and leaves later calls answering `busy`; it is reported as skipped (`credential file is not a regular file`), and reads are bounded and honour the discovery abort (#8195).
