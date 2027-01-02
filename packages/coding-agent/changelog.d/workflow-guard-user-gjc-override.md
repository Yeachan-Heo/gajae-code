### Added

- Expanded the agent-writable `.gjc/` allowlist outside planning phases to cover user-authored project definition directories (`.gjc/{skills,agents,rules,commands,prompts,instructions,hooks,extensions,tools}/**`) and project config files (`.gjc/{RULES.md,AGENTS.md,SYSTEM.md,settings.json,config.yml,mcp.json,.mcp.json,lsp.json,.lsp.json,lsp.yaml,lsp.yml,ssh.json}`), while keeping runtime-owned `.gjc/**` state, secrets, logs, plugins, symlinks, dangling symlinks, and hardlinks strictly protected (including case-insensitive `.gjc` matching on macOS/Windows).
- Added a fail-closed, one-shot interactive human confirmation override (`No — keep blocked` / `Yes — allow once`) for blocked workflow-guard mutations in attended top-level TUI sessions (excluding headless, subagent, hosted-child, SDK, confined, active Ultragoal, active inline goal, and autoresearch runs), with single-call `AsyncLocalStorage` propagation for `github` and canonical path-bound deferred `apply` verification for `ast_edit`.

### Fixed

- Forwarded `dialogOptions` (including `AbortSignal`) from `ExtensionUiController.showHookConfirm` and `InteractiveMode.showHookConfirm` to `showHookSelector`.
