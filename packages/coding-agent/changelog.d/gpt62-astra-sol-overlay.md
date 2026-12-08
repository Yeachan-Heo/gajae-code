### Added

- Temporary GPT-6.2 Astra/Sol prompt overlay for 6.2 models only. The overlay is appended to the system prompt at the before_agent_start point and includes model-adapted behavioral guidance, tool gating for ask/todo_write/task/subagent, and host precedence rules. Implemented in `packages/coding-agent/src/model-overlays/gpt-6-2-astra-sol/` with model matching, behavior building, and integration into agent-session. Source: https://github.com/snowykr/gjc-superkit at 710f1d6726d1199f727734cc3db67fff3d6b06e0 (MIT, Copyright 2025 Mario Zechner, 2026 Yeongyu Kim and senpi contributors). Long-term: per-model overlay system.

### Internal

- Added `BeforeAgentStartContributor` integration point for first-party internal prompt modifications at the before_agent_start phase (separate from user extensions).
