### Fixed

- The bash tool refuses `rm -r` and `find -delete` commands that would delete the filesystem root, the home directory, the session root, or a parent of the working directory, including `rm -rf "$HOME"` after a per-command `HOME=...` prefix (#8338).
