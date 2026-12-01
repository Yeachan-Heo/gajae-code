### Changed

- The session ownership counters in `gjc stats` count a write to a session another process held when this process claimed it as `write_while_held` (expected under `observe`, refused under `enforce`), and a write that no claim explains as `write_without_claim`, which is a bug worth reporting. Each `fail_open` is also counted by reason: `fail_open_unsupported_platform`, `fail_open_enolck`, `fail_open_enotsup`, `fail_open_timed_out` or `fail_open_other`.
