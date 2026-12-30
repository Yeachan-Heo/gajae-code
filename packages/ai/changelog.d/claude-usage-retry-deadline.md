### Fixed

- Claude usage checks give up at once when the next retry cannot start before the request timeout, for example on a 429 with a long `Retry-After`. Interactive startup and account selection no longer stall for the full 10s; they continue with the last known usage, or without usage data when there is none.
