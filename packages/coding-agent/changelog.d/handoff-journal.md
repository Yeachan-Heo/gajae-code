### Added

- Add the opt-in SDK `HandoffJournal` durable receipt API for embeddings. Each transfer binds an immutable transfer ID, source and target IDs, reviewed SHA-256 digest, and preallocated destination worktree and session identifiers, then persists serialized `prepared`, `applying`, `restored`, `verified`, and `completed` transitions plus terminal `rolled_back` and `unknown` outcomes.
- Serialize journal mutations across processes with per-transfer file locks and atomic fsynced receipt replacement. Repeated attempts return the current receipt without downgrading state, restarts read the authoritative receipt, and `unknown` outcomes refuse further transitions instead of silently retrying ambiguous writes. Receipts store no credentials or payloads.
