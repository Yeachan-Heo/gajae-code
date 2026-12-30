### Fixed

- When a Claude usage request ends on a `429` or `5xx` with `Retry-After`, automatic polls and account selection wait that long (counting at most 60 seconds of it) before asking for the account again. With older quota still on display they could ask again after about 10 seconds before.
