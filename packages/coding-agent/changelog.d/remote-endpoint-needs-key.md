### Fixed

- SDK `provider.endpoint.set` now reports `catalogStatus: "unauthenticated"` instead of `"unreachable"` when discovery skips a remote vLLM or SGLang endpoint because no key is available (#8487).
