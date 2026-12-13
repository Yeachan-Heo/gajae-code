### Fixed

- First-time CLI sign-in for vLLM and SGLang now binds credentials to the local discovery address when no endpoint is configured.
- Auth broker snapshots omit vLLM and SGLang keys bound to loopback addresses so they stay on the host that saved them.
