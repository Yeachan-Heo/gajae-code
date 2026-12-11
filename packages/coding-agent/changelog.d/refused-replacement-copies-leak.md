### Fixed

- A refused managed replacement whose cleanup receipt no longer matches its record is now forgotten when the receipt is retired, instead of staying in memory for the life of a long-running process such as the SDK broker host (#8184).
