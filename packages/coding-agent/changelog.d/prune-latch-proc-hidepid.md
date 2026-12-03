### Fixed

- Session owner sidecar pruning now stops for the rest of the process under a `/proc` mounted to hide processes, as documented, instead of retrying on every scheduled sweep. A process list that merely failed to read is still retried, since that can be transient (#8200).
