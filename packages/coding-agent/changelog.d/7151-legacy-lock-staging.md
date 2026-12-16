### Fixed

- Reap abandoned legacy UUID lock staging directories after their local PID is dead and their empty metadata has been unchanged for at least one minute, while retaining live, unknown, foreign-host, malformed, and recently touched entries. Recover matching orphaned staging-removal transitions without bypassing their remover ownership records. (#7151)
