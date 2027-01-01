### Fixed

- Bash commands whose destination remains unresolved, such as `git merge`, `git restore`, and variable-expanded writes, stay fail-closed so they cannot modify runtime-owned `.gjc` state. Read-only Python `sys.stdout`/`sys.stderr` writes are no longer misclassified as unresolved filesystem mutations, while write-capable constructors such as `zipfile.ZipFile` and `contextlib` stream redirection stay blocked and ordinary mapping assignments remain allowed.
