### Fixed

- Retried canonical transcript appends after a path-free Windows `sharing_violation` clears, checking the transcript's identity, size, and SHA-256 before each retry so an assistant reply is saved instead of aborting the turn (#8989).
