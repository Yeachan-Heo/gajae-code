### Fixed

- Multi-range reads now disclose lines omitted from a block capped by the 3,000-line or byte budget, include a re-read range hint, and attach truncation metadata instead of silently dropping the remainder of the block. Applies to local, in-memory, and internal-URL multi-range reads, raw and non-raw; blocks under the cap are unchanged.
