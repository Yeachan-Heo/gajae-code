### Fixed

- Output saves for GitHub failed-job logs, read-URL cache entries, `render_mermaid`, `eval` path-only sessions, and SSH path-only reservations now share the bounded artifact timeout instead of waiting indefinitely. Timed-out or failed saves return the generic artifact-failure notice without private error text, retry, or late artifact links, and cap visible output when the saved file was the only complete copy.
- Path-only SSH artifacts truncated at the storage size cap now include the same truncation marker in the saved file that file-sink artifacts use.
