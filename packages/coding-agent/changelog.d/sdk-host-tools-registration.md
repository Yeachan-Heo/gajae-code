### Fixed

- SDK `host_tools.register` now installs registered host tools into the owning session so providers can expose model-callable tools with invoke/cancel round-trips, disconnect cleanup, and collision checks against existing model-facing tool names.

### Changed

- The SDK reverse lease API (`ReverseLeaseRuntime.registerProvider`, `release`, `disconnect`, and `dispose`) documents that callers must handle both synchronous leases and Promises when provider definition installation or removal is asynchronous.
