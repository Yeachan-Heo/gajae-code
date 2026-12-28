### Fixed

- Fresh audits now load saved records and request images through the session’s verified artifact reader instead of reopening a file path. Reads reject changed files, expired session authority, and oversized evidence.
