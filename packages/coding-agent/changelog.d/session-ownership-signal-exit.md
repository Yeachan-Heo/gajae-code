### Changed

- In the session ownership counters of `gjc stats`, the claims a process still holds when SIGINT, SIGTERM or SIGHUP ends it (closing the terminal, Ctrl-C from outside, a host the broker stops) now count as `held_at_signal_exit`. `held_at_exit` keeps only claims a process left unreleased when it exited on its own, the missed releases it is meant to show.
