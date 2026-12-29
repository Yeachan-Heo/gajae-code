### Fixed

- `gjc gc --disk --prune` now preserves a surviving session's highest unclaimed artifact ID and ambiguous or out-of-range names. Legacy output at the allocation ceiling can remain on disk until a claim covers it.
