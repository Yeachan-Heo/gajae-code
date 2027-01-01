### Fixed

- Resuming a session restores its model preset and any roles changed in that session, for `/model` and for subagents. Previously only DEFAULT was kept and the other roles went back to `inherit`.

### Changed

- Changing a model role while a session preset is active is saved in that session instead of global settings.
