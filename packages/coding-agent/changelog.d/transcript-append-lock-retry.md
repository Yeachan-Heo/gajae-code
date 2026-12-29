### Fixed

- Retried canonical transcript appends after a path-free Windows `sharing_violation` clears, checking the transcript's identity, size, and SHA-256 before each retry so an assistant reply is saved instead of aborting the turn; each retry bounds the native pre-mutation lock wait so it fails fast instead of blocking the event loop (#8989).
