### Fixed

- Tools that ask for a writable artifact path (`render_mermaid`, `eval`, `ssh`, `github`, and URL reads) no longer reserve an artifact id in sessions whose artifacts live in a managed store, which never hands out a path. Each such call used to leave an empty `.artifact-id-<n>` claim file in the session's artifact directory, and `render_mermaid` printed a `Saved artifact: artifact://<n>` line that pointed at nothing.
