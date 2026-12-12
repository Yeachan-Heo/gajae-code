### Fixed

- A project `.env` can no longer set `BUN_INSPECT_PRELOAD`, `PROMPT_COMMAND`, `PYTHONHOME`, `RUBYOPT`, `RUBYLIB`, `LESSOPEN`, `LESSCLOSE`, `CCC_OVERRIDE_OPTIONS`, `COMPILER_PATH`, `GCC_EXEC_PREFIX`, or `LLVM_CACHE_PLUGIN_PATH` for bash tool commands and the other processes GJC starts with the filtered spawn environment. Each names code that Bun, an interactive bash, Python, Ruby, less, clang, or gcc runs on its own. Values exported by the launching shell are still honored.
