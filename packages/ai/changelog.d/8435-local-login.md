### Fixed

- First-time CLI sign-in for vLLM and SGLang now binds credentials to the local discovery address when no endpoint is configured.
- Auth broker snapshots omit vLLM and SGLang keys bound to loopback origins (including `*.localhost`) or left unbound, reject broker writes for them, and clients reject legacy broker snapshots that expose them instead of reporting success without a retrievable credential.
- Env-key migration for vLLM and SGLang skips unbound or loopback keys and binds remote keys to their configured non-loopback endpoint origin before upload.
