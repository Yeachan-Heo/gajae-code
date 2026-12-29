### Fixed

- Keep SDK tool output and `artifact://` reads working after a cold-retirement session fork. New operations use the committed fork, while a failed fork keeps the previous artifact owner.
