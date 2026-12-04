### Changed

- Added ESC-byte and single-byte printable ASCII fast paths across `@gajae-code/tui` input handling (`StdinBuffer`, `TUI.#handleInput`, `keys.ts`, and `KeybindingsManager`) to eliminate per-keystroke regex scans and redundant native FFI key-matching calls while preserving full parity for Kitty, modifyOtherKeys, base-layout, shifted symbol, and Korean Dubeolsik sequences.
- Replaced per-keystroke `JSON.stringify`, `structuredClone`, and redundant `.normalize("NFC")` calls on pure-ASCII input in `Editor` with direct scalar layout-cache comparison, shallow state snapshots, and ASCII-guarded NFC normalization.
