### Fixed

- Read calls no longer return an empty result when the selected output is one oversized line. Archive/internal/ACP tail reads keep a UTF-8 suffix preview, both-direction reads with a one-line budget fall back to a partial tail instead of an empty head window, and head previews report the retained bytes in their truncation metadata and receipts.
- When `secrets.enabled` is on and `secrets.yml` cannot be loaded completely, session, title, and recap provider requests are withheld instead of sending configured values unmasked.
- Column-capped output fails closed when a configured plain secret exceeds the retained lookbehind, preventing provider-bound fragments of long multiline secrets.
- SSH tail-only truncation metadata attributes oversized LF-terminated lines to their actual source line instead of the synthetic trailing empty line.
