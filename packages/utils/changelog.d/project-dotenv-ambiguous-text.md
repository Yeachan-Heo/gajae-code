### Fixed

- A project dotenv variable that takes its value from another one, and that Bun and GJC can read as different text, no longer reports either text as its source. Checks that inspect the declaration now refuse it.
