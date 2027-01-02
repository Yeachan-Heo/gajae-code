### Fixed

- Signed model preset registries are no longer rejected at random because an ordinary Ed25519 signature happens to contain text that looks like a secret token. The secret scan still checks every other registry string, and the signature must still be canonical 64-byte Base64 that verifies before a registry is accepted.
