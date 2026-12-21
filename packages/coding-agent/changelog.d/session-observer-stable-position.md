### Fixed

- Session Observer now orders tracked sessions by stable registration sequence instead of last-update recency, so the `(N/M)` header position and agent cycling stay fixed while a focused subagent streams updates. Recency is still used when choosing the initial focus target.
