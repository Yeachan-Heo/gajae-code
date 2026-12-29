### Fixed

- Keep `artifact://` reads and searches bound to an adopted namespace manager even when it hides its writable store. Path-only tools no longer consume an ID when that manager cannot provide a writable path.
