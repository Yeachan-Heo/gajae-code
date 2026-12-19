### Fixed

- Fixed the Venice DeepSeek leak detector treating a wrapperless DSML example as a malformed tool call when it sat inside an inline code span that crossed a line break. A code span now ends at its closing backticks or at a blank line, as in Markdown, rather than at every newline.
