### Fixed

- Bash recursive-deletion preflight no longer treats an unmatched `[` (such as the standalone `[` test builtin) as a pathname expansion, so normal shell `if [ ... ]` expressions are allowed while globbed command words like `[r]m` remain refused.
