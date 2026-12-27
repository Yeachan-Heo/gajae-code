### Changed

- Wired native Rust bindings for process incarnation start-time, host machine UUID, resident-cache blob operations, and parallel model-preset registry verification (`file-lock`, `machine-identity`, `process-incarnation`, `blob-store`, `model-preset-registry`).
- Deduplicated POSIX authority verification after unmocked apply in managed session storage, and optimized AST/path output formatting hot paths.
