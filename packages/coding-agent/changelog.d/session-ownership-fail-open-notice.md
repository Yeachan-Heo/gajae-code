### Changed

- Under the default session ownership mode `enforce`, a process whose session claim cannot lock (Windows, a filesystem without usable locks, a lock timeout) now says so once per process, or once per install on an unsupported platform such as Windows: `gjc can't check whether other processes have sessions open on this system (<reason>). Sessions open as before.` The TUI shows it as a warning; `-p`, ACP, SDK hosts and embeddings write it to stderr, never stdout. `observe` and `off` stay quiet.
