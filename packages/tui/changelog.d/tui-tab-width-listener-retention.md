### Fixed

- A `TUI` that is stopped but never disposed can now be garbage-collected. The default tab-width listener was created in the constructor's scope, which also captures `this`, so the module-level listener set kept every such instance alive.
