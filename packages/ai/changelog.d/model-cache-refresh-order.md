### Fixed

- Prevent older in-flight model-cache refreshes from overwriting newer rows, keep static-cache repairs from fencing active refreshes, and retain failed-refresh retry backoff across late v6 cache rows.
