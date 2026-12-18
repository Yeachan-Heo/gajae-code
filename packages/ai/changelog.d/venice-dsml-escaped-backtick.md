### Fixed

- Venice DeepSeek: an escaped backtick (`` \` ``) at the end of a line no longer opens a code span, so a malformed DSML payload on the next line is still caught and retried instead of passing as quoted text (#8532).
