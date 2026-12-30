### Changed

- Extract zero-dependency `@gajae-code/ai/thinking-efforts` leaf so CLI flag parsing avoids pulling `bun:sqlite` and provider compatibility modules.
- Filter `dynamic_model_provenance` in SQL and prior to `JSON.parse` inside `readModelCacheFromDatabase` with a bounded per-database parsed-row cache, and wrap `SqliteAuthCredentialStore.#initializeSchema` DDL in a single immediate transaction with an idempotent schema-current fast path.
