### Security

- The Devin provider no longer passes loader settings from a project `.env` (such as `NODE_OPTIONS` or `PYTHONPATH`) to the Devin CLI, for turns and model discovery alike, matching the Antigravity provider.
- A project `.env` can no longer loosen the Devin CLI's own `DEVIN_PERMISSION_MODE`. When the project declares it, Devin starts in `normal` mode unless the launching shell exports a different value.
