### Fixed

- The `/tree` selector and the HTML export now honor the silent-abort marker. A silently retried or silently aborted assistant message is no longer labelled `(aborted)` or `Aborted`, and an empty retried attempt is hidden from the tree and left out of the exported transcript.
