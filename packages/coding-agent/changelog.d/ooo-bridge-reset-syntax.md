### Fixed

- The `ooo` interview bridge now resets on every spelling GJC runs as a session reset, such as `/clear:`, not only `/clear` followed by a space or the end of input. A pending interview answer could otherwise restore the interview after the context was cleared. `/clear note`, which GJC sends as a prompt, no longer resets the interview.
