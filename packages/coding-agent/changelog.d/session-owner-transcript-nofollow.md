### Fixed

- A session owner sidecar no longer records a transcript path that is a symlink: the header check before recording opens the transcript without following symlinks, as every other transcript read does, so a sidecar sweep never acts on a link instead of the transcript.
