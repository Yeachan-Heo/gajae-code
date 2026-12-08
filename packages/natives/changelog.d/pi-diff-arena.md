### Performance

- Replace Myers diff `Rc<Component>` heap allocations in `crates/pi-diff` with a flat `Vec<ComponentNode>` arena using `u32` parent indices, switch token interning from SipHash to an inline 64-bit `FxHasher`, and use zero-copy slices with in-place whitespace deduplication in `diff_words_u16` while preserving byte-identical output.
