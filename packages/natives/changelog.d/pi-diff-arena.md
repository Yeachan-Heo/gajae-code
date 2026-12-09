### Performance

- Replace Myers diff `Rc<Component>` heap allocations in `crates/pi-diff` with a compacting flat `Vec<ComponentNode>` arena (`u32` parent indices + mark-and-compact reclamation) and an `O(min(old, new))` sliding ring-buffer frontier (keeping retained storage proportional to live frontier paths), add identical and prefix/append/truncate fast paths while preserving keyed `RandomState` token interning, and use zero-copy slices with in-place whitespace deduplication in `diff_words_u16` with byte-identical output.
