### Security

- Denied `GJC_AGY_CLI_PATH`, `GJC_AGY_MODE`, and `GJC_AGY_PERMISSION_MODE` from project dotenv overlays so repository `.env` files cannot select the spawned Antigravity executable, force native agent mode, or alter ACP permission policy.
