### Fixed

- Commands whose name begins with an unmatched `[` (such as the standard `[ -n "$VAR" ]` test builtin) are no longer refused by the recursive-deletion guard as pathname expansions.
