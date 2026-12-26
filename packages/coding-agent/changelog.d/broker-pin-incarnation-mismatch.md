### Fixed

- A persisted numeric credential pin now fails closed when the active broker identity omits its incarnation. Previously the pin was discarded and session startup could silently fall back to AUTO and select a different account; the surviving broker authority is now treated as the same pinned authority, while different broker URLs and known mismatched incarnations remain discarded.
