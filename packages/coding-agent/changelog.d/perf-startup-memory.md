### Changed

- Decoupled startup module graphs (`settings`, `discovery`, `cli/args`, `launch`, `main`, `agent-session`) and lazy-loaded optional heavy subsystems (`openai`/`@anthropic-ai/sdk` provider SDKs, QuickJS/`@babel/parser`, Python eval, Puppeteer/browser, `fresh-audit`, Cursor protobuf, HTML export, and `CHANGELOG.md`).
- Eliminated redundant full-catalog model cloning in `ModelRegistry.#finalizeModels` and empty-merge allocations, and added a lightweight `--list-models` / `--export` fast path in `commands/launch.ts` without loading `main.ts` or `@gajae-code/coding-agent`.
- Connected TUI Markdown/GIF LRU cache shedding to memory-pressure GC via `registerMemoryPressureCacheClearer`.
