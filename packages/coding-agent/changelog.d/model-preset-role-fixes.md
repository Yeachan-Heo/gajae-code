### Fixed

- `/model` Roles now shows and edits the active preset's effective assignments instead of stale global defaults. Inline role edits materialize the preset into concrete custom settings and display `Preset: custom`; preset switches and restarts keep the session preset and saved default in sync.
- A role picker opened while the model catalog is still loading keeps its assigned-model preselection, so confirming cannot overwrite the role with the first catalog row.
- Resume discards a stale `modelRoles` session chain when a crash interrupted profile materialization between the durable settings commit and the chain append.
- The removed role-editor component subpaths are explicitly blocked in the package export map instead of resolving through the component wildcard.
- The cheatsheet points at F2 presets for saved profiles, matching the roles-first `/model` flow.
