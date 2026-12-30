### Fixed

- `gjc setup provider --force` now retires the superseded generation's empty provider reload marker after a confirmed replacement or rollback, while preserving markers for another models config path, the current generation, and failed or uncertain rollbacks.
