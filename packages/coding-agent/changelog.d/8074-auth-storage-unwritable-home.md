### Fixed

- Starting gjc when the home directory (or `GJC_CODING_AGENT_DIR`) is not writable now prints a short message explaining what to fix and exits with code 1, instead of crashing with an uncaught `EPERM` stack trace from the credential store. The message no longer suggests `GJC_CONFIG_DIR`, which only renames the directory inside the home directory and cannot help when the home directory itself is read-only (#8074).
