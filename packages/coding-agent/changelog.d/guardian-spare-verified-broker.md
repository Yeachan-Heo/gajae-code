### Fixed

- On Darwin, bash shell cleanup spares a descendant as the shared SDK broker only when its full launch command exactly matches gjc's own broker spawn, the kernel-reported executable matches at that pid and incarnation, discovery publishes the same identity, and the broker's environment (read with `ps -E`) carries no startup-code injection variable (`DYLD_*`, `LD_PRELOAD`, `LD_AUDIT`, `BUN_OPTIONS`, `NODE_OPTIONS`). A broker started from a guarded shell with a preload is now reaped instead of surviving shell teardown as the endpoint later SDK clients trust.
