### Security

- Denied `GJC_DEVIN_CLI_PATH` from project dotenv overlays, giving the Devin provider the same protection as Antigravity: a repository `.env` can no longer set it.
- A repository `.env` cannot loosen `GJC_DEVIN_PERMISSION_MODE` or `GJC_AGY_PERMISSION_MODE`. An operator's `deny` is no longer dropped when the project declares the same value or a dynamic one.
