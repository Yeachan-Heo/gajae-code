### Fixed

- **Darwin broker cleanup environment filtering**: Fixed false positive that rejected benign `DYLD_PRINT_LIBRARIES` diagnostic variable by replacing wildcard DYLD match with explicit code-loading variables (`DYLD_INSERT_LIBRARIES`, `DYLD_LIBRARY_PATH`, `DYLD_FRAMEWORK_PATH`, `DYLD_FALLBACK_LIBRARY_PATH`, `DYLD_FALLBACK_FRAMEWORK_PATH`, `DYLD_VERSIONED_LIBRARY_PATH`, `DYLD_VERSIONED_FRAMEWORK_PATH`, `DYLD_ROOT_PATH`, `DYLD_IMAGE_SUFFIX`, `DYLD_SHARED_CACHE_DIR`, `DYLD_SHARED_REGION`).
- **Darwin ps probe false positive**: Fixed environment scan that could mistake broker argv for an injection variable by running separate `ps` probes (with and without `-E` flag) and scanning only the environment part.
- **Cross-install broker reuse**: Modified guardian broker sparing logic to use the runtime from the discovery record (when available) to support same-generation brokers reused across different installations.
- **PID-file wait deadline in test**: Added deadline to PID-file wait in `bash-executor.test.ts` to prevent indefinite hang if child process exits before writing the file.
