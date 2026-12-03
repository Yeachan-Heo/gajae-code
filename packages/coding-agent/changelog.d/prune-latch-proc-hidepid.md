### Fixed

- Session owner sidecar pruning now stops for the rest of the process under a `/proc` mounted to hide processes, as documented, instead of retrying on every scheduled sweep. A process list that merely failed to read is still retried, since that can be transient (#8200).
- A running file server (`file_server_running`, matched by process name) now refuses only the current sidecar prune sweep instead of disabling pruning until the process exits, so a briefly running `smbd`-named process no longer turns cleanup off in every live gjc (#8200).
