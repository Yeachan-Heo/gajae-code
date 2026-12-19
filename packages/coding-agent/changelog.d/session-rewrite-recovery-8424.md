### Fixed

- A session rewrite rejected at the transcript size limit no longer blocks later writes, so `/compact` can persist a smaller transcript (#8424).
