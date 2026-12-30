### Fixed

- Prevent older in-flight model-cache refreshes and interleaved unconditional writes from overwriting newer rows, preserve ordering across late v6 replacements, keep static-cache repairs from fencing active refreshes, and retain failed-refresh retry backoff across late v6 cache rows.
