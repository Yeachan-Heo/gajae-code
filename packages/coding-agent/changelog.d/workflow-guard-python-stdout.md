### Fixed

- Bash commands whose destination remains unresolved, such as `git merge`, `git restore`, and variable-expanded writes, stay fail-closed so they cannot modify runtime-owned `.gjc` state. Read-only Python `sys.stdout`/`sys.stderr` writes are no longer misclassified as unresolved filesystem mutations when `sys` is unshadowed and Python startup hooks cannot run, while write-capable constructors such as `zipfile.ZipFile` and `logging.FileHandler`, compound-suite stream rebinding, and `contextlib` stream redirection stay blocked and ordinary mapping assignments remain allowed.
