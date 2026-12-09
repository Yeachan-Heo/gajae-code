### Performance

- Replace Myers diff `Rc<Component>` heap allocations in `crates/pi-diff` with a flat `Vec<ComponentNode>` arena using `u32` parent indices, add identical and common-prefix fast paths while preserving keyed `RandomState` token interning, and use zero-copy slices with in-place whitespace deduplication in `diff_words_u16` with byte-identical output.
