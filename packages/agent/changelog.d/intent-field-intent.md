### Changed

- The injected intent argument is now `intent` (appended to tool schemas instead of forced first), omitted for DeepSeek models, and skipped when a tool schema already defines its own `intent` argument.
- Union-root tool schemas are left untouched instead of receiving a root `intent` property beside `anyOf`/`oneOf`.
