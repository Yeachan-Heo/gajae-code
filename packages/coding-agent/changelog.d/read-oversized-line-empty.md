### Fixed

- Read calls no longer return an empty result when the selected output is one oversized line. Archive/internal/ACP tail reads keep a UTF-8 suffix preview, both-direction reads with a one-line budget fall back to a partial tail instead of an empty head window, and head previews report the retained bytes in their truncation metadata and receipts.
