### Changed

- Replace O(N^2) quarantined-tree entry lookups in `crates/pi-natives/src/path_identity.rs` with an O(N) `TreeExpectedIndex` while preserving pre- and post-scrub `validate_tree_fd` directory-tree security invariants.
