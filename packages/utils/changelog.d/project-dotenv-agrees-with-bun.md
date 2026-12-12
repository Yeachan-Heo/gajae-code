### Fixed

- Recognize project dotenv values the way Bun loads them, so a value GJC ignores or removes when a project declares it is now recognized whatever its line endings, quoting or layout, and in every `.env.<mode>` file Bun may have loaded, including when the project itself assigns `NODE_ENV` or `BUN_ENV`. A different value from the launching shell is still kept when the project value is plain text.
