### Fixed

- First-time CLI sign-in for vLLM and SGLang now binds credentials to the local discovery address when no endpoint is configured.
- Auth broker snapshots omit vLLM and SGLang keys bound to loopback origins (including `*.localhost`) and reject broker writes for them instead of reporting success without a retrievable credential.
