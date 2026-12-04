### Fixed

- Model discovery now records a local server's discovery timeout (and other read-only or frozen transport errors) as the failure reason instead of "Attempted to assign to readonly property" (#8192).
