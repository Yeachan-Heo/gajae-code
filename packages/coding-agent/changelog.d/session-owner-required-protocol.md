### Added

- A session claim now refuses to open a session for writing when `~/.gjc/runtime/session-owners/required-protocol` names a newer claim protocol than this gjc speaks.
  - The error is `owners_protocol_newer`, and its message says to update GJC.
  - Under `enforce` the open is refused; `observe` only logs it.
  - The claim reads the file before it locks and again once it holds the lock.
  - No gjc writes the file yet. It lets a later version that changes how claims work stop this one from claiming in a way the later version cannot see.
  - A file there that does not hold a protocol number refuses claims with `owners_protocol_unreadable`, and the message names the file.
