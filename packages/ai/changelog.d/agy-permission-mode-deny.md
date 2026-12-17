### Security

- The Antigravity provider keeps an operator's `GJC_AGY_PERMISSION_MODE=deny` when the project `.env` declares the same value or a dynamic one, instead of falling back to `allow`.
