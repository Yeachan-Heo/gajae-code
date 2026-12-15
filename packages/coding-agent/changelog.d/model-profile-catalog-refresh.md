### Changed

- Updated model profiles for `opencodego`, `alibaba-token-plan-*`, and Fable variants to use the latest available models from each provider (deepseek-v4.1-flash, glm-5.3, mimo-v2.6-pro, claude-fable-5-2).
- Added 10 new tool-call models to the shared model catalog: minimax-m3.1-flash, kimi-k3.1-pro, longcat-2.5, hy4, hy4-flash, qwen4-max, step-5, gemini-4-argon (opencode-go); deepseek-v4.1-flash-1017, qwen4-max (alibaba-token-plan).
- Updated provider preset for alibaba-token-plan to reflect current model routing and API compatibility.

### Fixed

- Restricted OpenCode Go Kimi K3.1 Pro to its supported low/high/max efforts and rejected unsupported efforts before request dispatch.
- Routed OpenCode Go Gemini through the documented Google endpoint and preserved a distinct stable provider session identity for `/btw` conversations.
