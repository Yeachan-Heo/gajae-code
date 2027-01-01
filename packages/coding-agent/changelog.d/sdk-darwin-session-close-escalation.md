### Fixed

- On macOS, `session.close` again escalates to SIGTERM and SIGKILL for a durably identified slow or hung session host. Delivery rechecks the process incarnation immediately before the numeric kill; a small check-to-kill window remains because macOS has no atomic incarnation-pinned signal. Linux and Windows keep identity-bound native delivery.
