### Fixed

- The `ooo` bridge install commands in `docs/ooo-bridge-extension-contract.md`, current and legacy, now copy the downloaded example only after `shasum -a 256 -c` confirms its published digest. Before, they printed the digest and copied the file regardless, leaving the comparison to the reader.
