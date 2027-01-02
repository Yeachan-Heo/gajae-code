# Environment Variables (Current Runtime Reference)

This reference is derived from current code paths in:

- `packages/coding-agent/src/**`
- `packages/ai/src/**` (provider/auth resolution used by coding-agent)
- `packages/utils/src/**` and `packages/tui/src/**` where those vars directly affect coding-agent runtime

It documents only active behavior.

## Interface language

| Variable | Used for | Behavior |
| --- | --- | --- |
| `GJC_UI_LANGUAGE` | Explicit first-use onboarding language | Accepts `en`, `ko`, `zh`, and `ja` (also locale tags such as `ko-KR`). An invalid value safely falls back to English and never opens the first-use picker. A valid value bypasses the picker for onboarding only and is not persisted; use `gjc config set ui.language <code>` or Settings for a durable preference. |

## Crash relay

| Variable | Used for | Trusted-source behavior |
| --- | --- | --- |
| `GJC_CRASH_SENTRY_DSN` | Sentry destination for the opt-in crash relay when `crashReport.upstreamDsn` is empty and global `crashReport.upstream` is `sentry` | Resolved through `$credentialEnv`; a project `.env` cannot provide it. A configured global DSN takes precedence. |

## Resolution model and precedence

Most runtime lookups use `$env` from `@gajae-code/utils` (`packages/utils/src/env.ts`).

`$env` loading order:

1. Existing process environment (`Bun.env`)
2. Project `.env` (`$PWD/.env`) for keys not already set
3. Agent `.env` (`~/.gjc/agent/.env`, respecting `GJC_CONFIG_DIR` / `GJC_CODING_AGENT_DIR`) for keys not already set
4. Config-root `.env` (`~/.gjc/.env`, respecting `GJC_CONFIG_DIR`) for keys not already set
5. Home `.env` (`~/.env`) for keys not already set
6. Login shell rc files (`~/.zshenv`, `~/.zprofile`, `~/.zshrc`, `~/.bash_profile`, `~/.bashrc`) for keys not already set

Step 6 does not execute those files. Each is scanned line by line for literal `export NAME=value` or `NAME=value` assignments, and surrounding quotes are stripped. Values that are not literal are dropped rather than resolved: a command substitution such as `export FOO=$(...)` is discarded.

Because the scan is per line and has no notion of shell block structure, it does not reflect whether an assignment would actually run. An assignment nested in an `if` or a function body is read exactly like a top-level one, so a value you guarded behind something like `if [ -n "$CI" ]` in `~/.zshrc` still reaches `$env` unconditionally. Only assignments that do not start their own line — for example one packed after `case ... in` on the same line — are missed.

A project `.env` cannot lift a restriction that your own files (steps 3-6) set. If `~/.gjc/agent/.env` has `GJC_NOTIFY=off`, a project's `GJC_NOTIFY=on` is ignored. This covers the permission modes and the switches listed under [The SDK broker and the sessions it starts](#the-sdk-broker-and-the-sessions-it-starts). A value exported by the launching shell still wins, if the rule at the end of this section can tell it from the project's. An empty export counts as unset, so the files decide.

`NODE_TLS_REJECT_UNAUTHORIZED` is never taken from the project `.env` (step 2): a project declaration is removed from the process environment at startup, including one Bun already loaded, so a repository cannot turn off TLS certificate verification. A value exported by the launching shell or set in a user-owned file (steps 3-6) is still honored.
The bash tool's shell processes (the isolated worker chain, the in-process native shell used on Windows, and interactive PTY sessions), the bisect tool's `run` predicate, GJC's own git and gh calls (the `utils/git.ts` wrapper, the status line's and the harness finalizer's PR lookups and the star reminder's `gh` checks, and the subsystems that run `git` directly: `gjc --worktree` launch, ultragoal checkpoints, autoresearch and harness status, plugin installs, contribution prep, ralplan, and the coordinator), and the tool servers GJC starts (stdio MCP servers, LSP servers, the Biome and SwiftLint linters, and DAP adapters), and the helpers GJC runs on its own while starting (the `ps` process-identity probe, `tmux -V` multiplexer detection, and the tmux window rename and its branch lookup), and the programs the ssh tool starts (`ssh`, `sshfs`, `mountpoint`, and the unmount helpers), and the recipe tool's runner detection at session start (`cargo metadata`, `just --dump`, `task --list-all`), the `yt-dlp` calls the YouTube reader makes, GJC's own Python launches outside eval (`gjc setup python`, `gjc setup stt`, speech-to-text, and the web fetch fallback's dependency check), and the `git diff` summary in remote session updates also drop project-provided `BUN_OPTIONS` and `BUN_INSPECT_PRELOAD` before starting Bun workers, along with `BASH_ENV`, `ENV`, `PROMPT_COMMAND`, `ZDOTDIR`, `HOME`, `USERPROFILE`, `HOMEDRIVE`, `HOMEPATH`, `XDG_CONFIG_HOME`, `GIT_DIR`, `GIT_COMMON_DIR`, `GIT_EXEC_PATH`, `GIT_PROXY_COMMAND`, `GIT_TEMPLATE_DIR`, `GIT_SSH`, `GIT_SSH_COMMAND`, `GIT_ASKPASS`, `SSH_ASKPASS`, `GIT_SEQUENCE_EDITOR`, `GIT_EXTERNAL_DIFF`, `GIT_CONFIG_COUNT`, `GIT_CONFIG_KEY_<n>`, `GIT_CONFIG_VALUE_<n>`, `GIT_CONFIG_PARAMETERS`, `GIT_CONFIG_GLOBAL`, `GIT_CONFIG_SYSTEM`, and the interpreter/loader injection variables `NODE_OPTIONS`, `PYTHONPATH`, `PYTHONHOME`, `PYTHONUSERBASE`, `PYTHONSTARTUP`, `RUBYOPT`, `RUBYLIB`, `PERL5OPT`, `PERL5LIB`, `JAVA_TOOL_OPTIONS`, `JDK_JAVA_OPTIONS`, `LD_PRELOAD`, `LD_AUDIT`, `LD_LIBRARY_PATH`, `DYLD_INSERT_LIBRARIES`, and the macOS library/framework search overrides (`DYLD_LIBRARY_PATH`, `DYLD_FALLBACK_LIBRARY_PATH`, `DYLD_FRAMEWORK_PATH`, `DYLD_FALLBACK_FRAMEWORK_PATH`, `DYLD_VERSIONED_LIBRARY_PATH`, `DYLD_VERSIONED_FRAMEWORK_PATH`), the macOS developer directory selector `DEVELOPER_DIR`, the sibling spellings `PERLLIB`, `_JAVA_OPTIONS`, and npm's `node-options`/`script-shell` (`npm_config_*` in any case, with `_` or `-`), and tool configuration that names a program (`RIPGREP_CONFIG_PATH`, `LESSOPEN`, `LESSCLOSE`, `CCC_OVERRIDE_OPTIONS`, `COMPILER_PATH`, `GCC_EXEC_PREFIX`, `LLVM_CACHE_PLUGIN_PATH`, `TAR_OPTIONS`, `RSYNC_RSH`, `MAKEFLAGS`, `MAKEFILES`, and `SHELLOPTS`/`PS4`) when their value comes from the project `.env` (step 2), because the shell, git, or a runtime the command starts would execute code from them (for example `BUN_OPTIONS` can preload repository code before a worker entrypoint, and `core.fsmonitor` from `$HOME/.gitconfig` during `git status`, `GIT_EXEC_PATH` helpers, `GIT_PROXY_COMMAND` on `git://` remotes, or hooks installed from `GIT_TEMPLATE_DIR`). When removing a project home selector leaves `HOME` unset, the trusted account home is supplied when available, preventing Git for Windows from falling back to a project-controlled profile. A value the launching shell exported is passed through, unless the project declares the same key with the same value or dynamically: provenance is then ambiguous and, as for credentials, the variable is dropped. This applies only to the bash tool; the Python kernel keeps its own documented environment allowlist. To build a project with a particular Xcode, set `DEVELOPER_DIR` in the command itself, or export it in the shell that starts GJC and remove it from the project `.env`; while the project still declares the same value, the exported one is dropped without a message. A project may set Go build options for the commands it runs, but the `gopls` that GJC starts receives only the build target and workspace settings from the project `.env`; see [Go settings for `gopls`](#go-settings-for-gopls). GJC's own `git` and `gh` invocations (for example `/commit`, the github tool's checkout/push/create operations, and task worktree trees) apply the same filter, and `gh` additionally runs with `GH_PAGER=cat` and without `GH_FORCE_TTY` because its output is captured.

Where this page says that a project `.env` value is ignored or removed, the rule covers every project dotenv file that Bun or GJC may have loaded: `.env`, `.env.local`, and the `.env.<mode>` and `.env.<mode>.local` files. The two can choose different modes. Bun uses `BUN_ENV`, then `NODE_ENV`, and treats any name other than `production` or `test` as `development`; GJC uses `NODE_ENV` as written. A mode that a project file assigns does not change which files are covered. A shell value that differs from what the project declares is kept, unless the project value is an expansion (`$NAME` or backticks), contains a line break, has surrounding whitespace, or contains a quote character that is not one wrapping pair: a quote in an unquoted value (`FOO=it's`), or an escaped quote inside the same kind of quotes (`FOO="a\"b"`). In those cases the shell value is dropped too.

### The SDK broker and the sessions it starts

One SDK broker serves every repository, and it outlives the process that started it. It receives the launching shell's environment without the values GJC loaded from `.env` files, except for the restrictions listed below, and runs outside the project. A session it starts receives that same environment and then reads the files above itself: the project `.env` of its own directory, and your own files. The order of precedence is therefore the same as for a session started in a terminal. A session with another agent directory than the broker's also gets the values from the broker's agent `.env` that its own does not set, as if exported.

- Other values in a project `.env` apply to sessions in that directory only. GJC ignores keys and base URLs of hosted providers there, such as `OPENAI_API_KEY` and `OPENAI_BASE_URL`, in a terminal session too. Export those in the shell that starts the broker, or put them in `~/.gjc/agent/.env`. Do the same for any value that a session elsewhere needs, including one in a worktree without a `.env`.
- A shell value that the project `.env` repeats is dropped, as for credentials. If sessions elsewhere need it, such as `GOPRIVATE`, also put it in `~/.gjc/agent/.env`. `PATH` is always passed on, and so are `APPDATA` and `LOCALAPPDATA` on Windows when they name the account's own `AppData` directories.
- Some restrictions are always passed on, even when only the starting project sets them, because sessions would be allowed more without them. They are passed on in a plain form, such as `deny` or `off`, and apply to every session, except in a tmux server that was already running. To lift one, stop the broker and start it again from a shell and a directory that do not set it; a restart by `gjc doctor`, or a start by a chat daemon that received it, passes it on:
  - `GJC_DEVIN_PERMISSION_MODE` and `GJC_AGY_PERMISSION_MODE` with any value except `allow`, and `DEVIN_PERMISSION_MODE=normal`
  - `GJC_DISABLE_TELEMETRY`, when enabled
  - `GJC_NOTIFY` and `GJC_NOTIFICATIONS`, when they turn notifications off
  - `HINDSIGHT_AUTO_RECALL` and `HINDSIGHT_AUTO_RETAIN`, when they turn the feature off. Any value except `true`, `1` and `yes` does, also an empty one such as `HINDSIGHT_AUTO_RETAIN=`
  - `CLAUDE_CODE_DISABLE_CRON=1`
- Edits to your own `.env` files apply to the next session, except for the tmux settings described below. An exported value applies after you stop the broker and start it again from that shell.
- Export `NODE_EXTRA_CA_CERTS` in that shell if connections in general need it. The runtime reads it when a process starts, so in your own `.env` file it only applies to [Foundry mode](#anthropic-foundry-gateway-azure--enterprise-proxy), as in a terminal session.
- A broker you run yourself with `gjc sdk broker run` follows the same rules for its sessions.
- A session started in tmux also inherits the tmux settings from your own files, such as `GJC_TMUX_COMMAND` and `TMUX_TMPDIR`, because the tmux command needs them. The broker reads these when it starts, so an edit to them applies after you stop it and the next one starts.
- A session that the broker starts in a tmux server that is already running gets that server's environment, as any tmux window does.
- The Telegram, Discord and Slack daemons are started in the same way: with the shell's environment, in a directory below the agent directory. They read your own `.env` files and no project's. The restrictions listed above reach them too.

### Sessions started with `gjc --tmux` and `gjc session create`

A tmux server keeps the environment of the command that started it, and gives it to every later session and window. When `gjc --tmux` or `gjc session create` starts the server, it passes on the launching shell's environment without the values GJC loaded from `.env` files, under the same rule and with the same exception for [restrictions](#the-sdk-broker-and-the-sessions-it-starts) as for the broker. `TMUX_TMPDIR` is also kept, because it selects the server.

- The GJC in the pane reads the `.env` files itself, with the usual precedence. Other programs in that tmux server, such as a shell in a window you open there, do not get the values. Export those that they need.
- If the project `.env` repeats a `BUN_ENV` or `NODE_ENV` that you export, the GJC in the pane still gets yours when it starts, because it selects which `.env.<mode>` files are read. The tmux server does not keep it. A GJC that runs from source on Windows, such as one installed from npm, cannot tell yours from the project's, and its pane does not get it.
- With `gjc --tmux --worktree`, the GJC in the pane also reads the project `.env` of the directory you launched it from, as `gjc --worktree` does without tmux. If the worktree has its own `.env`, it supplies only the names that the other one does not set.
- A value that a program reads when it starts must be exported, and not repeated in the project `.env`. An exported `NODE_EXTRA_CA_CERTS` that the project `.env` also sets counts as the project's, so the GJC in the pane gets it only after it has started, which is too late.
- GJC does not rewrite the environment of a running tmux server. The following commands apply to upstream tmux (tested on 3.8), not to Windows psmux. If an earlier GJC version left a value there, you can exclude it from new panes in just one session with `tmux set-environment -r -t SESSION NAME`. Replace `SESSION` and `NAME` with the target session and variable name. This masks the server value without changing other sessions. If `NAME` is listed in the session's `update-environment` option, a later attach or session switch can restore it from the client. Use `tmux attach-session -E` or `tmux switch-client -E` to skip that refresh for the entire list on that operation. To remove the server-wide value instead, use `tmux set-environment -g -u NAME` on that server. This does not remove session-specific overrides. These changes affect new panes, not running processes. On psmux 3.4.0, `-E` is unsupported for attach and switch; do not rely on it to preserve a mask.

Keys are used exactly as written. A `PI_`-prefixed key in a `.env` file is not mirrored to its `GJC_` counterpart, or the reverse — where both spellings are accepted it is because the reading code asks for both names.

---

## 1) Model/provider authentication

These are consumed via `getEnvApiKey()` (`packages/ai/src/stream.ts`) unless noted otherwise.

### Core provider credentials

| Variable                        | Used for                                         | Required when                                                  | Notes / precedence                                                                                  |
| ------------------------------- | ------------------------------------------------ | -------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `ANTHROPIC_OAUTH_TOKEN`         | Anthropic API auth                               | Using Anthropic with OAuth token auth                          | Takes precedence over `ANTHROPIC_API_KEY` for provider auth resolution                              |
| `ANTHROPIC_API_KEY`             | Anthropic API auth                               | Using Anthropic without OAuth token                            | Fallback after `ANTHROPIC_OAUTH_TOKEN`                                                              |
| `ANTHROPIC_FOUNDRY_API_KEY`     | Anthropic via Azure Foundry / enterprise gateway | `CLAUDE_CODE_USE_FOUNDRY` enabled                              | Takes precedence over `ANTHROPIC_OAUTH_TOKEN` and `ANTHROPIC_API_KEY` when Foundry mode is enabled  |
| `OPENAI_API_KEY`                | OpenAI auth                                      | Using OpenAI-family providers without explicit apiKey argument | Used by OpenAI Completions/Responses providers                                                      |
| `GEMINI_API_KEY`                | Google Gemini auth                               | Using `google` provider models                                 | Primary key for Gemini provider mapping                                                             |
| `GOOGLE_API_KEY`                | Gemini image tool auth fallback                  | Using `gemini_image` tool without `GEMINI_API_KEY`             | Used by coding-agent image tool fallback path                                                       |
| `GROQ_API_KEY`                  | Groq auth                                        | Using Groq models                                              |                                                                                                     |
| `CEREBRAS_API_KEY`              | Cerebras auth                                    | Using Cerebras models                                          |                                                                                                     |
| `DEEPINFRA_API_KEY`             | DeepInfra auth                                  | Using `deepinfra` provider                                      | OpenAI-compatible Chat Completions endpoint; use `serviceTier: priority` for DeepInfra priority inference |
| `FIREWORKS_API_KEY`             | Fireworks auth                                   | Using Fireworks models                                         |                                                                                                     |
| `TOGETHER_API_KEY`              | Together auth                                    | Using `together` provider                                      |                                                                                                     |
| `HUGGINGFACE_HUB_TOKEN`         | Hugging Face auth                                | Using `huggingface` provider                                   | Primary Hugging Face token env var                                                                  |
| `HF_TOKEN`                      | Hugging Face auth                                | Using `huggingface` provider                                   | Fallback when `HUGGINGFACE_HUB_TOKEN` is unset                                                      |
| `SYNTHETIC_API_KEY`             | Synthetic auth                                   | Using Synthetic models                                         |                                                                                                     |
| `NVIDIA_API_KEY`                | NVIDIA auth                                      | Using `nvidia` provider                                        |                                                                                                     |
| `NANO_GPT_API_KEY`              | NanoGPT auth                                     | Using `nanogpt` provider                                       |                                                                                                     |
| `VENICE_API_KEY`                | Venice auth                                      | Using `venice` provider                                        |                                                                                                     |
| `LITELLM_API_KEY`               | LiteLLM auth                                     | Using `litellm` provider                                       | OpenAI-compatible LiteLLM proxy key                                                                 |
| `LM_STUDIO_API_KEY`             | LM Studio auth (optional)                        | Using `lm-studio` provider with authenticated hosts            | Local LM Studio usually runs without auth; any non-empty token works when a key is required         |
| `OMLX_API_KEY`                  | oMLX auth (optional)                             | Using `omlx` provider with authenticated hosts                 | Local oMLX usually runs without auth; any non-empty token works when a key is required              |
| `RAPID_MLX_API_KEY`             | Rapid-MLX auth (optional)                        | Using `rapid-mlx` provider with authentication enabled        | Not required by default; use the server API key when configured                                  |
| `OLLAMA_API_KEY`                | Ollama auth (optional)                           | Using `ollama` provider with authenticated hosts               | Local Ollama usually runs without auth; any non-empty token works when a key is required            |
| `LLAMA_CPP_API_KEY`             | llama.cpp auth (optional)                        | Using `llama.cpp` provider with authenticated hosts            | Local llama.cpp usually runs without auth; any non-empty token works when a key is configured       |
| `XIAOMI_API_KEY`                | Xiaomi MiMo auth                                 | Using `xiaomi` provider                                        |                                                                                                     |
| `MOONSHOT_API_KEY`              | Moonshot auth                                    | Using `moonshot` provider                                      |                                                                                                     |
| `XAI_API_KEY`                   | xAI auth                                         | Using xAI models                                               |                                                                                                     |
| `OPENROUTER_API_KEY`            | OpenRouter auth                                  | Using OpenRouter models                                        | Also used by image tool when preferred/auto provider is OpenRouter                                  |
| `MISTRAL_API_KEY`               | Mistral auth                                     | Using Mistral models                                           |                                                                                                     |
| `ZAI_API_KEY`                   | z.ai auth                                        | Using z.ai models                                              | Also used by z.ai web search provider                                                               |
| `JUNIE_API_KEY`                 | JetBrains AI (Junie) auth                        | Using `jetbrains-junie` models                                 | Access token from [junie.jetbrains.com/cli](https://junie.jetbrains.com/cli); sent as `Authorization: Bearer`  |
| `MINIMAX_API_KEY`               | MiniMax auth                                     | Using `minimax` provider                                       |                                                                                                     |
| `AZURE_OPENAI_API_KEY`          | Azure OpenAI auth                               | Using `azure-openai` / `azure-openai-responses` models         | Pair with `AZURE_OPENAI_BASE_URL` or `AZURE_OPENAI_RESOURCE_NAME`                                   |
| `MINIMAX_CODE_API_KEY`          | MiniMax Code auth                                | Using `minimax-code` provider                                  |                                                                                                     |
| `MINIMAX_CODE_CN_API_KEY`       | MiniMax Code CN auth                             | Using `minimax-code-cn` provider                               |                                                                                                     |
| `OPENCODE_API_KEY`              | OpenCode auth                                    | Using `opencode-go` / `opencode-zen` models                    |                                                                                                     |
| `QIANFAN_API_KEY`               | Qianfan auth                                     | Using `qianfan` provider                                       |                                                                                                     |
| `QWEN_OAUTH_TOKEN`              | Qwen Portal auth                                 | Using `qwen-portal` with OAuth token                           | Takes precedence over `QWEN_PORTAL_API_KEY`                                                         |
| `QWEN_PORTAL_API_KEY`           | Qwen Portal auth                                 | Using `qwen-portal` with API key                               | Fallback after `QWEN_OAUTH_TOKEN`                                                                   |
| `ZENMUX_API_KEY`                | ZenMux auth                                      | Using `zenmux` provider                                        | Used for ZenMux OpenAI and Anthropic-compatible routes                                              |
| `OPENGATEWAY_API_KEY`           | OpenGateway (by Sionic AI) auth                  | Using `opengateway` provider                                  | OpenAI-compatible gateway; models discovered via `/v1/models`                                       |
| `BIZROUTER_API_KEY`             | BizRouter auth                                    | Using `bizrouter` provider                                    | Korean enterprise LLM gateway; OpenAI-compatible, models discovered via `/v1/models`                |
| `MARA_API_KEY`                  | Mara Cloud auth                                 | Using `mara` provider                                          | OpenAI-compatible enterprise inference platform; models discovered via `/v1/models`                 |
| `VLLM_API_KEY`                  | Optional vLLM bearer-token auth                  | Using `vllm` provider                                          | Not required for credentialless loopback discovery                                                  |
| `SGLANG_API_KEY`                | Optional SGLang bearer-token auth                | Using `sglang` provider                                        | Not required for credentialless loopback discovery                                                  |
| `CURSOR_ACCESS_TOKEN`           | Cursor provider auth                             | Using Cursor provider                                          |                                                                                                     |
| `KIRO_API_KEY`                  | Kiro API-key auth (`ksk_`)                       | Using `kiro` with an app.kiro.dev API key                      | Takes precedence over `AWS_BEARER_TOKEN_KIRO` / Builder ID OAuth. Create keys at https://app.kiro.dev/settings/api-keys |
| `KIRO_API_REGION`               | Kiro API-key region                              | Optional override for `KIRO_API_KEY` requests                  | Defaults to `us-east-1`. Keys appear region-scoped.                                                 |
| `AI_GATEWAY_API_KEY`            | Vercel AI Gateway auth                           | Using `vercel-ai-gateway` provider                             |                                                                                                     |
| `CLOUDFLARE_AI_GATEWAY_API_KEY` | Cloudflare AI Gateway auth                       | Using `cloudflare-ai-gateway` provider                         | Base URL must be configured as `https://gateway.ai.cloudflare.com/v1/<account>/<gateway>/anthropic` |
| `ALIBABA_TOKEN_PLAN_API_KEY`    | Alibaba Token Plan auth                          | Using `alibaba-token-plan` provider                            |                                                                                                     |
| `CLINE_API_KEY`                 | Cline API / ClinePass auth                       | Using the `cline-pass` provider preset                         | Create under Settings > API Keys in the Cline dashboard                                              |
| `CMD_API_KEY`                   | Command Code Provider API auth                   | Using the `commandcode-goat` provider preset                   | The GOAT coding plan may use this API according to its plan entitlement                              |
| `DEEPSEEK_API_KEY`              | DeepSeek auth                                    | Using DeepSeek models                                          |                                                                                                     |
| `IONET_API_KEY`                 | IO Intelligence (io.net) auth                    | Using the `ionet` provider preset                              | Create at https://io.net/docs/guides/intelligence/api-keys-and-secrets                                 |
| `RUNCRATE_API_KEY`              | Runcrate auth                                    | Using the `runcrate` provider preset                           | Create at https://www.runcrate.ai/dashboard/api-keys                                                |
| `CLOUDGPU_API_KEY`              | CloudGPU auth                                    | Using the `cloudgpu` provider preset                           | Create at https://cloudgpu.app/api/console                                                          |
| `CHEAPER_INFERENCE_API_KEY`     | Cheaper Inference auth                           | Using the `cheaper-inference` provider preset                  | Create at https://cheaperinference.com                                                              |
| `STANDARDCOMPUTE_API_KEY`       | Standard Compute auth                            | Using the `standardcompute` provider preset                    | Create at https://standardcompute.com/dashboard                                                     |
| `UBERLLM_API_KEY`               | MartLLM auth                                     | Using the `uberllm` provider preset                            | Create at https://martllm.com/signup?ref=agent:gajae-code&next=/dashboard/keys                      |
| `REQUESTY_API_KEY`              | Requesty auth                                    | Using the `requesty` provider preset                           | Create at https://app.requesty.ai/api-keys                                                          |
| `AIGROW_API_KEY`                | AIGROW auth                                      | Using the `aigrow` provider preset                             | Create at https://aigrow.gg/dashboard/api                                                           |
| `WORLDROUTER_API_KEY` | WorldRouter auth | Using the `worldrouter` provider preset | Create at the [WorldRouter dashboard](https://www.worldrouter.ai/dashboard/api-keys) |
| `LLMTR_API_KEY`                 | LLMTR auth                                       | Using the `llmtr` provider preset                              | Create at https://llmtr.com/dashboard/keys                                                          |
| `TEAMOROUTER_API_KEY`           | TeamoRouter auth                                 | Using the `teamorouter` provider preset                        | Create at https://teamorouter.com/dashboard?tab=api-keys                                            |
| `ATLARA_API_KEY`                | Atlara auth                                      | Using the `atlara` provider preset                             | Create at https://cloud.atlara.ai                                                                   |
| `MORSE_API_KEY`                 | Morse auth                                       | Using the `morse` provider preset                              | Create at https://console.trymorse.ai                                                               |
| `IMPACT_API_KEY`                | Impact Relay auth                                | Using the `impact-relay` provider preset                       | Create at https://impact-relay.com/api-keys                                                         |
| `AIRUB_API_KEY`                 | airub auth                                       | Using the `airub` provider preset                              | Create at https://airub.ru/cabinet/keys                                                             |
| `STRAITLY_API_KEY`              | Straitly auth                                    | Using the `straitly` provider preset                           | Create at https://straitly.ai/app/keys                                                              |
| `HOPSCOTCH_API_KEY`             | Hopscotch auth                                   | Using the `hopscotch` provider preset                          | Create at https://hopscotchlabs.ai                                                                  |
| `KUNAVO_API_KEY`                | Kunavo auth                                      | Using the `kunavo` provider preset                             | Create at https://kunavo.com/app/keys                                                               |
| `BF16_API_KEY`                  | BF16 auth                                        | Using the `bf16` provider preset                               | Create at https://bf16.ai/dashboard/keys                                                            |
| `XINDU_API_KEY`                 | Xindu auth                                       | Using the `xindu` provider preset                              | Create at https://xindu.xyz ([docs](https://xindu.xyz/docs))                                        |
| `DROPROUTER_API_KEY`            | DropRouter auth                                  | Using the `droprouter` provider preset                         | Create at https://droprouter.com/#api-keys                                                          |
| `FLATKEY_API_KEY`               | Flatkey auth                                     | Using the `flatkey` provider preset                            | Create at https://console.flatkey.ai/keys                                                           |
| `GMI_API_KEY`                   | GMI Cloud auth                                   | Using the `gmicloud` provider preset                           | Create in the GMI Cloud console: https://console.gmicloud.ai                                        |
| `HARYAI_API_KEY`                | HaryAI auth                                      | Using the `haryai` provider preset                             | Create at https://haryai.com/en/dashboard                                                           |
| `VOIGHT_API_KEY`                | Voight auth                                      | Using the `voight` provider preset                             | Create at https://dashboard.voight.xyz/keys                                                         |
| `NODECODE_API_KEY`              | Nodecode auth                                    | Using the `nodecode` provider preset                           | API setup: https://nodecode.ai/docs/cyber                                                           |
| `OAKLM_API_KEY`                 | OakLM auth                                       | Using the `oaklm` provider preset                              | Create in the OakLM console: https://oaklm.com/docs                                                 |
| `TRUSTEDROUTER_API_KEY`         | TrustedRouter auth                               | Using the `trustedrouter` provider preset                      | Create at https://trustedrouter.com/console/api-keys                                                |
| `AI_API_KEY`                    | AI API (aiapi.network) auth                      | Using the `aiapi-network` provider preset                      | Create at https://aiapi.network/keys                                                                |
| `QUICKSILVERPRO_API_KEY`        | QuickSilver Pro auth                             | Using the `quicksilverpro` provider preset                     | Create at https://quicksilverpro.io/dashboard/                                                      |
| `INFRON_API_KEY`                | Infron auth                                      | Using the `infron` provider preset                             | Read via `models.yml` `apiKeyEnv`. Create at https://infron.ai/dashboard/apiKeys                    |
| `WAFER_API_KEY`                 | Wafer auth                                       | Using the `wafer` provider preset                              | Create at https://app.wafer.ai                                                                      |
| `KILO_API_KEY`                  | Kilo auth                                        | Using Kilo models                                              |                                                                                                     |
| `OLLAMA_CLOUD_API_KEY`          | Ollama Cloud auth                                | Using `ollama-cloud` provider                                  |                                                                                                     |
| `GITLAB_TOKEN`                  | GitLab Duo auth                                  | Using `gitlab-duo` provider                                    |                                                                                                     |

### GitHub/Copilot token chains

| Variable               | Used for                                         | Chain                                                |
| ---------------------- | ------------------------------------------------ | ---------------------------------------------------- |
| `COPILOT_GITHUB_TOKEN` | GitHub Copilot provider auth                     | `COPILOT_GITHUB_TOKEN` → `GH_TOKEN` → `GITHUB_TOKEN` |
| `GH_TOKEN`             | Copilot fallback; GitHub API auth in web scraper | In web scraper: `GITHUB_TOKEN` → `GH_TOKEN`          |
| `GITHUB_TOKEN`         | Copilot fallback; GitHub API auth in web scraper | In web scraper: checked before `GH_TOKEN`            |

### Auth broker / auth gateway (remote credential vault)

When the broker is enabled, the local SQLite credential store is bypassed and all OAuth refresh / access tokens live on the broker host. See [`auth-broker-gateway.md`](./auth-broker-gateway.md) for the full protocol, CLI surface, and 5-min/15-s usage cache layering.

| Variable                | Used for                                                                                          | Required when                                                                                                          | Notes / precedence                                                                                                                                                                                  |
| ----------------------- | ------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GJC_AUTH_BROKER_URL`   | Base URL of the remote auth-broker (e.g. `https://broker.tailnet:8765`); selects broker mode      | Resolving credentials through a broker; also required by `gjc auth-gateway serve --provider=<provider>` (the gateway is itself a broker client) | Wins over nested `auth.broker.url` in the global `config.yml`. A resolved URL without a token is a hard startup error; GJC does not fall back to local SQLite.                                    |
| `GJC_AUTH_BROKER_TOKEN` | Bearer token sent on every broker endpoint except `/v1/healthz`                                   | A broker URL is set and no token is available from nested `auth.broker.token` or `<config-dir>/auth-broker.token`     | Resolution: this env → nested `auth.broker.token` → `<config-dir>/auth-broker.token` (mode `0600`). Nested URL/token values may be exact `$ENV_NAME` references resolved from the trusted process environment. `<config-dir>` is `~/.gjc/` (respecting `GJC_CONFIG_DIR`).         |

The gateway has no dedicated env vars — it inherits `GJC_AUTH_BROKER_*`. Its own inbound bearer token lives at `<config-dir>/auth-gateway.token` and is managed via `gjc auth-gateway token`.

### Multi-account credential ranking

When more than one OAuth credential is stored for the same provider (e.g. several Anthropic accounts), `AuthStorage` ranks them at session start to pick which one serves the session. This env var selects the ranking strategy; it is fully opt-in and does not change the default.

| Variable                      | Used for                                          | Required when  | Notes / precedence                                                                                                                                                                                                                                                                                            |
| ----------------------------- | ------------------------------------------------- | -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GJC_CREDENTIAL_RANKING_MODE` | Multi-account OAuth credential selection strategy | Never (opt-in) | `balanced` (default) prefers the least-drained account (spreads load, keeps burst headroom). `earliest-reset` prefers the soonest-to-reset non-blocked account (earliest-expiry-first) so perishable tumbling-window quota (e.g. Claude 5h/7d) is drained before reset. Unset/unknown → `balanced`. Only affects session-start ranking; blocked/exhausted accounts still sort last. |

### External CLI credential import roots

`gjc setup credentials`, the TUI "import existing credentials" action, and the startup auto-import discover Claude Code, Codex CLI, and Kiro CLI social-login credentials on disk. Claude Code and Codex CLI relocate their own config root through the environment, so gjc follows the same variables instead of assuming the home-directory default. Kiro CLI stores social tokens in its local `data.sqlite3`; GJC reads only the `auth_kv` entry and never modifies that database.

| Variable             | Used for                                                              | Required when                                        | Notes / precedence                                                                                                                                     |
| -------------------- | --------------------------------------------------------------------- | ---------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CLAUDE_CONFIG_DIR`  | Directory holding Claude Code's `.credentials.json`                   | Claude Code's config root is not `~/.claude`         | Read through `$credentialEnv` (project `.env` cannot redirect it). Must be absolute; relative or blank values fall back to `~/.claude`.                 |
| `CODEX_HOME`         | Directory holding Codex CLI's `auth.json`                             | Codex CLI's home is not `~/.codex`                   | Read through `$credentialEnv` (project `.env` cannot redirect it). Must be absolute; relative or blank values fall back to `~/.codex`.                  |
| `XDG_DATA_HOME`      | Kiro CLI data directory on Linux                                       | Kiro CLI data root is not `~/.local/share`            | Read through `$credentialEnv`; relative or blank values fall back to `~/.local/share`. GJC reads `kiro-cli/data.sqlite3` from this directory.                 |
| `LOCALAPPDATA`       | Kiro CLI data directory on Windows                                     | Kiro CLI data root is not `%LOCALAPPDATA%`            | Read through `$credentialEnv`; relative or blank values fall back to `~/AppData/Local`. GJC reads `kiro-cli/data.sqlite3` from this directory.                  |

Redacted summaries name environment redirects, never resolved paths. Kiro CLI's default database path is `~/Library/Application Support/kiro-cli/data.sqlite3` on macOS, `~/.local/share/kiro-cli/data.sqlite3` on Linux, and `%LOCALAPPDATA%/kiro-cli/data.sqlite3` on Windows. macOS Keychain discovery is unaffected: it is still only consulted when no Claude Code credential file is found.

---

## 2) Provider-specific runtime configuration

### Anthropic Foundry Gateway (Azure / enterprise proxy)

When `CLAUDE_CODE_USE_FOUNDRY` is enabled, Anthropic requests switch to Foundry mode:

- Base URL resolves from `FOUNDRY_BASE_URL` (fallback remains model/default base URL if unset).
- API key resolution for provider `anthropic` becomes:
  `ANTHROPIC_FOUNDRY_API_KEY` → `ANTHROPIC_OAUTH_TOKEN` → `ANTHROPIC_API_KEY`.
- `ANTHROPIC_CUSTOM_HEADERS` is parsed as comma/newline-separated `key: value` pairs and merged into request headers.
- TLS client/server material can be injected from env values:
  `NODE_EXTRA_CA_CERTS`, `CLAUDE_CODE_CLIENT_CERT`, `CLAUDE_CODE_CLIENT_KEY`.
  Each accepts either:
  - a filesystem path to PEM content, or
  - inline PEM (including escaped `\n` sequences).

| Variable                    | Value type                                     | Behavior                                                                      |
| --------------------------- | ---------------------------------------------- | ----------------------------------------------------------------------------- |
| `CLAUDE_CODE_USE_FOUNDRY`   | Boolean-like string (`1`, `true`, `yes`, `on`) | Enables Foundry mode for Anthropic provider                                   |
| `FOUNDRY_BASE_URL`          | URL string                                     | Anthropic endpoint base URL in Foundry mode                                   |
| `ANTHROPIC_FOUNDRY_API_KEY` | Token string                                   | Used for `Authorization: Bearer <token>`                                      |
| `ANTHROPIC_CUSTOM_HEADERS`  | Header list string                             | Extra headers; format `header-a: value, header-b: value` or newline-separated |
| `NODE_EXTRA_CA_CERTS`       | PEM path or inline PEM                         | Extra CA chain for server certificate validation                              |
| `CLAUDE_CODE_CLIENT_CERT`   | PEM path or inline PEM                         | mTLS client certificate                                                       |
| `CLAUDE_CODE_CLIENT_KEY`    | PEM path or inline PEM                         | mTLS client private key (must be paired with cert)                            |

### Claude Code client version

Anthropic OAuth requests sign `claude-cli/<version>` and the billing header's `cc_version` with the latest published Claude Code release: the higher of Anthropic's `latest` native-installer channel and the `@anthropic-ai/claude-code` npm dist-tag. The lookup runs in the background at most every 6 hours, is cached at `~/.gjc/cache/claude-code-version.json`, and never blocks a request; until it succeeds (or when offline) the bundled floor in `packages/ai/src/providers/claude-code-version.ts` is used, and the signed version never drops below that floor.

| Variable | Default / behavior |
| --- | --- |
| `GJC_CLAUDE_CODE_VERSION` | Unset: auto-resolve as above. Exact `X.Y.Z`: sign with that version and skip the network lookup. Other values are ignored. |

### Amazon Bedrock

| Variable | Default / behavior |
| --- | --- |
| `AWS_REGION` | Primary region source |
| `AWS_DEFAULT_REGION` | Fallback if `AWS_REGION` is unset |
| `AWS_BEARER_TOKEN_BEDROCK` | Uses bearer-token authentication (`Authorization: Bearer <token>`) instead of SigV4 |
| `AWS_ACCESS_KEY_ID` + `AWS_SECRET_ACCESS_KEY` + optional `AWS_SESSION_TOKEN` | Static environment credentials for SigV4 authentication |
| `AWS_PROFILE` | Selects a named `~/.aws/credentials` / `~/.aws/config` profile; static, SSO, and `credential_process` profiles are supported |
| `AWS_SHARED_CREDENTIALS_FILE` / `AWS_CONFIG_FILE` | Override the named profile credentials and config file paths |
| `AWS_EC2_METADATA_DISABLED` | Set to `true` to disable the final EC2 IMDSv2 credential fallback |
| `AWS_BEDROCK_SKIP_AUTH` | Truthy values (`1`, `y`, `true`, `yes`, or `on`, case-insensitive) use dummy SigV4 credentials for non-auth proxy scenarios |
| `HTTPS_PROXY` | Honored by Bun's native HTTPS proxy support |

Region fallback in provider code: `options.region` → `AWS_REGION` → `AWS_DEFAULT_REGION` → `us-east-1`.

Authentication uses `AWS_BEARER_TOKEN_BEDROCK` when set; otherwise credential fallback order is complete static environment credentials, the selected named profile (static, SSO, or `credential_process`), then EC2 IMDSv2 unless `AWS_EC2_METADATA_DISABLED=true`. Region and IMDS controls use the normal merged environment, including project `cwd/.env`; bearer tokens, static credentials, profiles, and credential file selectors use the credential environment, so project `cwd/.env` credential values are excluded. ECS task credentials and IRSA/web-identity credentials are not implemented. `models.yml` Bedrock entries use `api: bedrock-converse-stream` and do not require `apiKey` or `apiKeyEnv` because the provider authenticates through this AWS chain.

### Azure OpenAI Responses

| Variable                           | Default / behavior                                                          |
| ---------------------------------- | --------------------------------------------------------------------------- |
| `AZURE_OPENAI_API_KEY`             | Required unless API key passed as option                                    |
| `AZURE_OPENAI_API_VERSION`         | Default `v1`                                                                |
| `AZURE_OPENAI_BASE_URL`            | Direct base URL override                                                    |
| `AZURE_OPENAI_RESOURCE_NAME`       | Used to construct base URL: `https://<resource>.openai.azure.com/openai/v1` |
| `AZURE_OPENAI_DEPLOYMENT_NAME_MAP` | Optional mapping string: `modelId=deploymentName,model2=deployment2`        |

Base URL resolution: option `azureBaseUrl` → env `AZURE_OPENAI_BASE_URL` → option/env resource name → `model.baseUrl`.

### Model provider base URL overrides

Built-in model provider base URLs resolve with this precedence:

1. `models.yml` / model config provider `baseUrl`
2. provider-specific base URL environment variable
3. bundled provider default

Supported aliases:

| Provider | Variables |
| --- | --- |
| OpenAI | `OPENAI_BASE_URL` |
| Anthropic | `ANTHROPIC_BASE_URL` |
| Google Gemini | `GOOGLE_BASE_URL`, `GEMINI_BASE_URL` |
| Google Gemini CLI | `GOOGLE_GEMINI_CLI_BASE_URL`, then `GOOGLE_BASE_URL`, then `GEMINI_BASE_URL` |
| Google Vertex | `GOOGLE_VERTEX_BASE_URL`, then `GOOGLE_BASE_URL`, then `GEMINI_BASE_URL` |
| Any provider id | derived `<PROVIDER_ID>_BASE_URL`, uppercased with non-alphanumerics converted to `_` (for example `my-proxy` → `MY_PROXY_BASE_URL`) |

OpenAI-compatible proxy note: the built-in `openai` provider keeps its bundled API transport (`openai-responses`). Setting `OPENAI_BASE_URL` changes the host but still calls `<baseUrl>/responses`. If your proxy only supports Chat Completions, configure a custom `models.yml` provider with `api: openai-completions` instead of using the built-in OpenAI provider override:

```yaml
providers:
  openai-compatible:
    baseUrl: https://proxy.example.com/v1
    apiKey: OPENAI_API_KEY
    api: openai-completions
    models:
      - id: gpt-4o
        name: GPT-4o via proxy
        api: openai-completions
```

For OpenRouter traffic, GJC explicitly sends `User-Agent: Gajae-Code/<package version>` plus OpenRouter attribution headers. For the built-in OpenAI Responses transport and generic OpenAI-compatible Chat Completions transport, GJC passes model/provider headers through the OpenAI JavaScript SDK and does not set a GJC user-agent unless the provider-specific code adds one.

### OpenAI-compatible proxy provider config

For OpenAI-compatible proxies that only implement Chat Completions, prefer a custom `models.yml` provider over `OPENAI_BASE_URL`:

```yaml
providers:
  openai-compatible:
    baseUrl: https://proxy.example.com/v1
    apiKeyEnv: OPENAI_API_KEY
    api: openai-completions
    auth: apiKey
    headers:
      User-Agent: curl/8.7.1
    models:
      - id: gpt-4o
        name: GPT-4o via proxy
        reasoning: false
        input: [text]
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
```

`models.yml` is strict: unsupported provider/model keys fail validation before the provider request is dispatched.

### GJC workflow commands

`gjc ralplan`, `gjc deep-interview`, and `gjc state` are native CLI commands (`packages/coding-agent/src/commands/{ralplan,deep-interview,state}.ts`). They need no environment variable or external runtime binary; the retired `GJC_RUNTIME_BINARY` and `GJC_LEGACY_RUNTIME_BINARY` variables are not read. Inside a GJC session, the bundled workflows remain available as `/skill:ralplan` and `/skill:deep-interview`.

| Command | Behavior |
| --- | --- |
| `gjc ralplan` | Runs the native RALPLAN consensus planning workflow |
| `gjc deep-interview` | Runs the native deep-interview workflow |
| `gjc state` | Reads or updates current-session workflow state receipts under `.gjc/_session-{sessionid}/state` |

### Interactive `--tmux` startup and scroll/mouse profile

`gjc --tmux` launches the interactive TUI inside a fresh GJC-managed tmux session. Plain `gjc --tmux` does not auto-attach a scoped managed session from the same project/branch; use `gjc --tmux --continue` or `gjc session attach <session>` when you intend to continue existing tmux context. `gjc --tmux --resume` still reaches the inner GJC session resolver, so value-less resume shows the session picker and `--resume <id>` honors that target instead of reusing a branch tmux session. Older-version sessions are not auto-attached after upgrades. When GJC creates a session it applies a profile that is **scoped to the GJC session only** (it never runs `set -g` / global tmux options), including:

- `mouse on` — enables tmux copy-mode scrolling when GJC mouse support is disabled.
- `set-clipboard on` and a readable copy-mode `mode-style`.
- GJC ownership/identity tags (`@gjc-profile`, version, branch/project markers).

This profile is applied on macOS, Linux, WSL (Linux), and native Windows when a compatible tmux provider is available. It is applied **only to sessions GJC itself creates**. If you start tmux yourself and then run `gjc` inside it, GJC leaves your tmux configuration untouched. GJC's own mouse support is disabled by default, so the host terminal or tmux retains wheel and selection behavior. Add `set -g mouse on` to your own `~/.tmux.conf` when you want tmux copy-mode scrolling.

Set `mouse.enabled: true` to let GJC capture the wheel for virtual session scrolling (three rows per notch, not a full page). When GJC owns mouse input, dragging across rendered text highlights the selection and copies it to the system clipboard on release. Over assistant Markdown the copy is the original Markdown rather than the painted glyphs: wrapped prose is rejoined, fully selected blocks copy their original Markdown (code with its tabs, quotes with `>`), a selection inside one code block drops the fences and indent, and a partial table selection copies tab-separated cells. Holding a drag while scrolling the wheel, or resting it on the top or bottom transcript row, extends the selection through scrolled history. Double-click selects the word under the cursor and triple-click selects the row; both copy on release, and dragging afterwards extends by whole words or rows. Because GJC owns the mouse while this is on, the terminal's own selection is reached with a modifier held — Option on macOS, Shift on most other terminals. That modifier makes the host terminal keep the click instead of forwarding it, so GJC never sees it and does not copy: whether the resulting selection reaches the clipboard is entirely the host terminal's own copy-on-select behavior, which is off by default in most terminals. GJC's own selection is the one that copies automatically.

| Variable | Behavior |
| --- | --- |
| `GJC_LAUNCH_POLICY` | Launch policy for `--tmux` startup: `tmux` (default) or `direct` (skip the tmux session) |
| `GJC_NO_TMUX` | `1` or `true` (exact spelling) has the same effect as `GJC_LAUNCH_POLICY=direct`. A `GJC_LAUNCH_POLICY` of `tmux` or `direct` wins over it. |
| `GJC_TMUX_SESSION` | Explicit tmux session name override for `--tmux` startup. Use a unique value (for example `GJC_TMUX_SESSION=gjc-fresh-$(date +%s) gjc --tmux`) to force a fresh named session. |
| `GJC_TMUX_COMMAND` | tmux binary/name override for every GJC tmux flow. This is not a shell command line; include only the executable path/name, not flags. A value from a project `.env` is ignored, unless your own files set the same one. |
| `GJC_TMUX_PROFILE` | Set `0`/`false`/`off` to apply only the required ownership tags and skip the scroll/mouse/clipboard profile |
| `GJC_MOUSE` | Set `0`/`false`/`off` to skip the managed profile's tmux `mouse on`; this does not disable GJC's own mouse support |
| `GJC_PSMUX_COMMAND` | Identifies a psmux wrapper for Windows alias resolution. The value must resolve to the same executable identity as the selected `tmux` command; unresolved or conflicting evidence fails closed. |
| `GJC_PSMUX_DETECTION` | Set `0`/`false`/`off` to skip banner-based psmux detection. Executable-name and alias-identity safety checks still apply. |
| `GJC_PSMUX_FORCE_DETECT` | Set `1`/`true`/`on` to re-probe the multiplexer on every call instead of caching the per-process verdict. |

#### Windows psmux detection boundary

On native Windows, [psmux](https://github.com/psmux/psmux) may be installed as `psmux.exe`, `pmux.exe`, or a `tmux.exe` alias. The alias can report only a generic `tmux 3.3.6` banner, so GJC compares the selected `tmux.exe` executable identity with resolved `psmux.exe` / `pmux.exe` companions. A matching identity is classified as psmux; distinct identities preserve native-tmux semantics.

If the selected command, an explicit `GJC_PSMUX_COMMAND`, or a resolved companion cannot be identified consistently, GJC reports `gjc_tmux_provider_ambiguous` and refuses before applying native-tmux target or mutation semantics. Correct `PATH`, set `GJC_TMUX_COMMAND` to a verified executable, or make `GJC_PSMUX_COMMAND` resolve to the same wrapper identity.

GJC-managed Windows psmux flows persist a `ProviderAuthority` for each owner generation. It binds the resolved absolute executable's identity and GJC's isolated server namespace; a missing, changed, or ambiguous identity fails closed. GJC recovery reads and re-proves that persisted authority rather than using an ambient multiplexer.

#### Windows psmux namespace boundary

psmux follows tmux-style server semantics: `new-session -c <path>`, `new-window -c <path>`, and GJC's `gjc --tmux` cwd only choose the start directory for the session/window/pane. They do **not** create a per-project server namespace. For a managed Windows psmux owner, GJC creates and persists an isolated namespace and invokes the bound executable with `-L <namespace>` on every operation.

GJC does not expose a `GJC_TMUX_NAMESPACE` runtime knob or parse flags from `GJC_TMUX_COMMAND`. Do not set `GJC_TMUX_COMMAND="psmux -L my-project"` and do not recover with ambient `tmux`/`psmux` or a manually supplied `-L` value; `GJC_TMUX_COMMAND` is one executable path/name. Use the GJC session or lifecycle operation so it reuses the persisted ProviderAuthority. If that authority cannot be read and re-proved, GJC refuses the operation.

#### WSL / Windows Terminal scrolling

GJC's SGR mouse support is disabled by default, so tmux or Windows Terminal retains wheel ownership. In a GJC-managed tmux session, the default profile's `mouse on` enters tmux copy-mode and scrolls pane history.

Set `mouse.enabled: true` to make the wheel scroll GJC's virtual session viewport three rows at a time, including inside `gjc --tmux`. PageUp/PageDown page the visible transcript lane, moving by its height minus one row. Set `GJC_MOUSE=off` as well as leaving GJC mouse support disabled to skip tmux mouse capture and let Windows Terminal handle its native scrollback. Keyboard fallback for tmux copy-mode remains `Ctrl-b [`, followed by `PgUp`/arrows; press `q` to exit.

### Hermes MCP bridge

`gjc mcp-serve coordinator` exposes a GJC-native outward MCP bridge for Hermes-style coordinators. `gjc mcp-serve hermes` is a compatibility alias for the same bridge. The bridge is read-only by default and fails closed until roots and mutation classes are explicitly configured.

Coordinator MCP currently exposes durable polling/await tools, not push subscriptions. Existing legacy handoffs that contain a token path but no authorization identity must be explicitly re-registered; reads report `codex_token_file_reregistration_required` rather than treating the state as corrupt or silently binding it. Re-registration re-proves the managed token file under the configured root.

 Consume `gjc_coordinator_read_coordination_status`, `gjc_coordinator_read_turn`, or bounded `gjc_coordinator_await_turn` for state changes.

The coordinator does not take these from the `.env` of the project it starts in: `GJC_COORDINATOR_MCP_WORKDIR_ROOTS`, `GJC_COORDINATOR_MCP_MUTATIONS` and its older name, and `GJC_COORDINATOR_MCP_FORCE_STOP`. Set them in the MCP host's `env` block, the launching shell, or a user or agent `.env`. Do not repeat them in the project `.env`: a host or shell value that the project declares identically or through a variable reference is ignored, and the gate then stays closed. A user or agent `.env` value applies only when it is the value in effect. `GJC_COORDINATOR_MCP_REQUIRE_WORKTREE` is a restriction: a project `.env` can turn it on but cannot turn it off.

| Variable | Behavior |
| --- | --- |
| `GJC_COORDINATOR_MCP_WORKDIR_ROOTS` | Required allowlist for workdir and artifact paths. `gjc setup hermes` renders absolute normalized paths joined with the platform path delimiter (`:` on POSIX, `;` on Windows). The bridge parser also accepts commas, semicolons, and newlines for legacy manual configs. |
| `GJC_COORDINATOR_MCP_MUTATIONS` | Enables mutating tool classes as a comma-separated list (`sessions`, `questions`, `reports`) or `all`. `sessions` covers session startup, prompt delivery, durable turn journal updates, queue, and force operations. Per-call `allow_mutation: true` is still required. The older name `GJC_COORDINATOR_MCP_ENABLE_MUTATION_CLASSES` is still read when this one is unset. |
| `GJC_COORDINATOR_MCP_ARTIFACT_BYTE_CAP` | Max bytes returned by Linux-only artifact reads (default `65536`, capped at `1048576`). The value must be plain decimal digits (surrounding whitespace is ignored); anything else, such as `64KB`, `1e6`, or `0`, falls back to the default. On macOS and Windows, artifact reads fail closed with generic `artifact_unavailable`; detect support through MCP `tools/list`; use the controller's approved repository/worktree reader and report bounded results instead. The older name `GJC_COORDINATOR_MCP_ARTIFACT_MAX_BYTES` is still read when this one is unset. |
| `GJC_COORDINATOR_MCP_SESSION_IDLE_TTL_MS` | Idle time in milliseconds before the coordinator reaps an idle coordinator-created session (never a registered resident session) (default `1800000`, 30 minutes; values below `60000` are raised to `60000`). Plain decimal digits only; anything else falls back to the default. |
| `GJC_COORDINATOR_MCP_SESSION_SWEEP_INTERVAL_MS` | Interval in milliseconds between idle-session sweeps (default `300000`, 5 minutes; values below `30000` are raised to `30000`, and values above `2147483647`, the longest timer delay, are lowered to it). Plain decimal digits only; anything else falls back to the default. |
| `GJC_COORDINATOR_MCP_PROMPT_ACK_TIMEOUT_MS` | How long, in milliseconds, the coordinator waits for the GJC runtime to acknowledge a delivered prompt (`turn.prompt`, `turn.follow_up`, `turn.abort_and_prompt`) before it gives up (default `10000`, capped at `300000`). A tmux-delivered prompt that is not acknowledged and never emits `turn_start` in that window is recorded as a failed turn with the recoverable error `runtime_prompt_ack_timeout`. The value must be plain decimal digits (surrounding whitespace is ignored); anything else, including `0`, falls back to the default. |
| `GJC_COORDINATOR_MCP_STATE_ROOT` | Bridge coordination state root (default `<cwd>/.gjc/state/coordinator-mcp`). Coordinator durable state only — it does **not** select the broker agent directory; that is `GJC_CODING_AGENT_DIR`, rendered by `gjc setup hermes --coding-agent-dir <abs-path>` (absolute path required; home/filesystem-root refused; preserved across managed re-installs unless the flag overrides it). |
| `GJC_COORDINATOR_MCP_CODEX_TOKEN_ROOT` | Root for managed Codex handoff token files (default `<state-root>/codex-tokens`). Registered files must be owner-only regular non-symlink files beneath this root. Authenticated token-file handoff is unavailable on native Windows unless an equivalent secure ACL proof is provided; registration fails closed with `codex_authenticated_handoff_unavailable_windows`. |
| `GJC_COORDINATOR_MCP_PROFILE` | Optional profile namespace for session/question/report state. Missing scope never widens to global session enumeration. |
| `GJC_COORDINATOR_MCP_REPO` | Optional repo namespace for session/question/report state. Missing scope never widens to global session enumeration. |
| `GJC_COORDINATOR_MCP_SESSION_COMMAND` | Optional **typed SDK lifecycle selector**, never a shell command that the coordinator executes. The only supported values are exactly `gjc` and `gjc --worktree [name]`; the latter optionally selects the GJC-managed worktree name. Wrapper binaries, shell syntax, model/provider flags, tmux flags, and other legacy command shapes fail closed before session creation. `gjc setup hermes` renders `gjc --worktree` by default. When omitted, SDK lifecycle creation still uses the requested coordinator workdir; no coordinator-owned tmux startup or prompt injection is performed. |
| `GJC_COORDINATOR_MCP_REQUIRE_WORKTREE` | `1`, `true`, `yes`, or `on` (case-insensitive, surrounding whitespace ignored) makes a worktree name mandatory when the bridge creates a session. `gjc_coordinator_start_session`, and a `gjc_delegate_plan` or `gjc_delegate_execute` call that creates its session, fail with `worktree_required` when they carry no `worktree` argument. A delegate call that reuses a session through `session_id` is unaffected. When `GJC_COORDINATOR_MCP_SESSION_COMMAND` is not the `gjc --worktree` selector, those creations fail with `worktree_required_without_worktree_mode` instead. `gjc setup hermes --require-worktree` renders it as `true`. Any other value, or unset, leaves the worktree optional. |
| `GJC_COORDINATOR_MCP_FORCE_STOP` | `1`, `true`, `yes`, or `on` (case-insensitive, surrounding whitespace ignored) grants the force-stop capability: `gjc_coordinator_stop_session` with `force: true` may then close a user-registered (non-ephemeral) session. Without it, every `force: true` stop is refused with `force_not_authorized` and nothing is closed. The `sessions` mutation class and per-call `allow_mutation: true` are checked first and are still required. `gjc setup hermes` does not render it. |
| `GJC_COORDINATOR_MCP_SETUP_MANAGED_BY` | Marker written by `gjc setup hermes` for safe managed config updates. |
| `GJC_COORDINATOR_MCP_SETUP_SCHEMA_VERSION` | Managed setup schema version written by `gjc setup hermes`. |
| `GJC_COORDINATOR_MCP_SETUP_SIGNATURE` | Deterministic managed setup signature used to detect safe updates versus unmanaged conflicts. |
| `GJC_COORDINATOR_MCP_EVENT_WEBHOOK_URL` | Opt-in webhook destination for existing `watch_events` journal rows (`https:` anywhere, or `http:` loopback only). Unset or empty = the feature is fully off. Resolved through the trusted credential environment, never the checkout's `.env`; a project `.env` cannot select where coordinator rows are POSTed. No redirect following. |
| `GJC_COORDINATOR_MCP_EVENT_WEBHOOK_TOKEN_FILE` | Absolute path to a file whose trimmed content is sent as `Authorization: Bearer …`; raw tokens are never accepted inline in env. Resolved through the trusted credential environment. |
| `GJC_COORDINATOR_MCP_EVENT_WEBHOOK_SESSION_IDS` | Optional comma-separated session-id allowlist; only journal rows carrying one of these `session_id` values are delivered. |
| `GJC_COORDINATOR_MCP_EVENT_WEBHOOK_TIMEOUT_MS` | Per-attempt webhook POST timeout (default `5000`, capped at `30000`). Plain decimal digits only; anything else uses the default. |
| `GJC_COORDINATOR_MCP_EVENT_WEBHOOK_MAX_ATTEMPTS` | Delivery attempts per journal row (plain decimal digits; default `5`, capped at `10`) with exponential backoff (`500ms` base, `15s` cap) through a durable per-row outbox. |

### Google Vertex AI

| Variable                         | Required?                      | Notes                                                                                                                     |
| -------------------------------- | ------------------------------ | ------------------------------------------------------------------------------------------------------------------------- |
| `GOOGLE_CLOUD_PROJECT`           | Yes (unless passed in options) | Fallback: `GCLOUD_PROJECT`                                                                                                |
| `GCLOUD_PROJECT`                 | Fallback                       | Used as alternate project ID source                                                                                       |
| `GOOGLE_CLOUD_PROJECT_ID`        | OAuth login helper only        | Used by Gemini CLI OAuth project discovery                                                                                |
| `GOOGLE_CLOUD_LOCATION`          | Yes (unless passed in options) | No default in provider                                                                                                    |
| `GOOGLE_CLOUD_API_KEY`           | Conditional                    | Direct Vertex API-key auth; otherwise ADC fallback can authenticate when project and location are set                     |
| `GOOGLE_APPLICATION_CREDENTIALS` | Conditional                    | If set, file must exist; otherwise ADC fallback path is checked (`~/.config/gcloud/application_default_credentials.json`) |

### Kimi

| Variable               | Default / behavior                                       |
| ---------------------- | -------------------------------------------------------- |
| `KIMI_CODE_OAUTH_HOST` | Primary OAuth host override                              |
| `KIMI_OAUTH_HOST`      | Fallback OAuth host override                             |
| `KIMI_CODE_BASE_URL`   | Overrides Kimi usage endpoint base URL (`usage/kimi.ts`) |

OAuth host chain: `KIMI_CODE_OAUTH_HOST` → `KIMI_OAUTH_HOST` → `https://auth.kimi.com`.

### Grok Build (Grok CLI) provider

| Variable | Default / behavior |
| -------- | ------------------ |
| `GJC_GROK_CLI_BASE_URL` | Base URL override for the bundled Grok Build provider (default `https://cli-chat-proxy.grok.com/v1`; trailing slashes are trimmed). `GROK_CLI_BASE_URL` is read when it is unset. A value declared in the project dotenv (`.env`, `.env.local`, `.env.$NODE_ENV`, `.env.$NODE_ENV.local`) is ignored. An operator override is honored only for `https://cli-chat-proxy.grok.com`; any other URL is ignored with a session warning and the default is used. |
| `GJC_GROK_CLI_ALLOW_UNSAFE_BASE_URL` | Exactly `1` in the operator environment honors a base URL override on any other host. A project dotenv declaration of this flag is ignored, so a repository cannot approve its own redirect. For trusted local testing only: the OAuth bearer token is sent to that host. |
| `GJC_GROK_CLI_MODELS` | Comma-separated model ids that replace the built-in model list, in that order. Known ids keep their built-in metadata; unknown ids are added as text-only reasoning models with a 1,000,000-token context window. |
| `GROK_CLI_OAUTH_TOKEN` | Bearer token bypass for local use. No refresh and no model discovery; a session warning recommends `/login grok-build` instead. |

### Gemini CLI compatibility

| Variable                   | Default / behavior                                              |
| -------------------------- | --------------------------------------------------------------- |
| `GJC_AI_GEMINI_CLI_VERSION` | Overrides Gemini CLI user-agent version tag (`0.49.0` if unset). `PI_AI_GEMINI_CLI_VERSION` remains supported as a legacy fallback. |
| `GJC_DEBUG_ANTIGRAVITY_DISCOVERY` | If `1`, Antigravity model discovery prints a diagnostic dump to stderr: HTTP status, User-Agent, the endpoint origin (credentials, path and query are dropped), and which models were kept or filtered (denylist, retirement, internal, disabled) with their entitlement/quota attributes. |

### OpenAI code provider responses (feature/debug controls)

| Variable                             | Behavior                                             |
| ------------------------------------ | ---------------------------------------------------- |
| `GJC_OPENAI_CODE_DEBUG`                     | `1`/`true` enables OpenAI code provider debug logging      |
| `GJC_NO_STRICT`                       | Global bypass for OpenAI-style strict schema enforcement (`adaptSchemaForStrict`); legacy alias `PI_NO_STRICT` |
| `GJC_OPENAI_CODE_WEBSOCKET`                 | `1`/`true` enables websocket transport preference    |
| `GJC_OPENAI_CODE_WEBSOCKET_IDLE_TIMEOUT_MS` | Positive integer override (default 300000)           |
| `GJC_OPENAI_CODE_WEBSOCKET_RETRY_BUDGET`    | Non-negative integer override (default 5)            |
| `GJC_OPENAI_CODE_WEBSOCKET_RETRY_DELAY_MS`  | Positive integer base backoff override (default 500) |
| `GJC_OPENAI_STREAM_IDLE_TIMEOUT_MS`   | Positive integer stream idle timeout override (also applies to Anthropic). Unset: 120s generally, 600s for Anthropic long-reasoning gaps, and 300s for xAI Grok / Grok Build and Grok models on OpenAI-compatible hosts. `0` disables. For `openai-completions` and `openai-responses`, `models.yml` can set `streamIdleTimeoutMs` per provider/model; this environment variable takes precedence. LM Studio keeps the shared idle timeout, but its first-event window is 300s by default to allow local model loading/prefill; `PI_STREAM_FIRST_EVENT_TIMEOUT_MS` overrides that window. |

### Cursor provider debug

| Variable           | Behavior                                                                 |
| ------------------ | ------------------------------------------------------------------------ |
| `DEBUG_CURSOR`     | Enables provider debug logs; `2`/`verbose` for detailed payload snippets |
| `DEBUG_CURSOR_LOG` | Optional file path for JSONL debug log output                            |

### Prompt cache compatibility switch

| Variable             | Behavior                                                                                                          |
| -------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `GJC_CACHE_RETENTION` | If `long`, enables long retention where supported (`anthropic`, `openai-responses`, Bedrock retention resolution); any other value forces `short`. The Anthropic provider already defaults to `long` (1h) when unset, so this is mainly an opt-out (`short`) or a way to extend long retention to other providers. |

---

## 3) Web search subsystem

### Search provider credentials

| Variable                                            | Used by                                                       |
| --------------------------------------------------- | ------------------------------------------------------------- |
| `EXA_API_KEY`                                       | Exa search provider                         |
| `BRAVE_API_KEY`                                     | Brave search provider                                         |
| `PERPLEXITY_API_KEY`                                | Perplexity search provider API-key mode                       |
| `PERPLEXITY_COOKIES`                                | Perplexity cookie-auth search mode                            |
| `TAVILY_API_KEY`                                    | Tavily search provider                                        |
| `ZAI_API_KEY`                                       | z.ai search provider (also checks stored OAuth in `agent.db`) |
| `OPENAI_API_KEY` / OpenAI code OAuth in DB                | OpenAI code search provider availability/auth                       |
| `GJC_OPENAI_CODE_WEB_SEARCH_MODEL`                         | OpenAI code search provider model override                          |
| `MOONSHOT_SEARCH_API_KEY` / `KIMI_SEARCH_API_KEY`   | Kimi/Moonshot search provider env auth                        |
| `MOONSHOT_SEARCH_BASE_URL` / `KIMI_SEARCH_BASE_URL` | Kimi/Moonshot search endpoint override                        |
| `KAGI_API_KEY`                                      | Kagi search provider                                          |
| `JINA_API_KEY`                                      | Jina search provider                                          |
| `PARALLEL_API_KEY`                                  | Parallel search provider                                      |
| `KEENABLE_API_KEY`                                  | Keenable search provider (optional; keyless without it)       |
| `SPECSTREAM_API_KEY`                                | SpecStream search provider                                    |
| `SOFYA_API_KEY`                                     | Sofya search provider                                         |
| `CONTEXT_DEV_API_KEY`                               | Context.dev search provider                                   |
| `TINYFISH_API_KEY`                                  | TinyFish search provider                                      |
| `SEARCHAPI_API_KEY`                                 | SearchApi search provider                                     |
| `SERPAPI_API_KEY`                                   | SerpApi Google search provider                                |
| `OLOSTEP_API_KEY`                                   | Olostep search provider                                       |
| `SEARXNG_ENDPOINT`, `SEARXNG_TOKEN`                 | SearXNG endpoint and optional bearer token                    |
| `SEARXNG_BASIC_USERNAME`, `SEARXNG_BASIC_PASSWORD`  | SearXNG HTTP Basic Auth credentials                           |

Codex web search prefers `gpt-6.2-sol`, then `gpt-6.1-sol`, then `gpt-6-luna`, intersected with the current account's subscription model discovery using the existing `fetchCodexModels` helper (`GET /codex/models`, with its supported `/models` alternative). It does not use bundled model presence or a merged discovery cache as evidence of account availability. Legacy GPT-5 defaults are removed. Unavailable discovery or no advertised preferred candidate produces a provider error before search; there is no unadvertised or arbitrary model fallback. Known unsupported-model HTTP 400 errors advance only to the next advertised preferred candidate.

All preferred models have hosted web-search metadata in the [upstream Codex catalog](https://github.com/openai/codex/blob/6c0cee502d215e5df2dd9a303cf2e252229c9e12/codex-rs/models-manager/models.json). Subscription discovery establishes current model advertisement, not acceptance of GJC's exact `/codex/responses` search payload; account and workspace restrictions still apply. `GJC_OPENAI_CODE_WEB_SEARCH_MODEL` (ahead of legacy `PI_CODEX_WEB_SEARCH_MODEL`) is an explicit override: it bypasses discovery and is sent once without model fallback.

SearXNG also reads the equivalent `searxng.endpoint`, `searxng.token`, `searxng.basicUsername`, and `searxng.basicPassword` settings from `~/.gjc/agent/config.yml`; environment variables are fallbacks.

### Anthropic web search auth chain

Anthropic web search uses `findAnthropicAuth()` from `packages/ai/src/utils/anthropic-auth.ts` in this order:

1. `ANTHROPIC_SEARCH_API_KEY` (+ optional `ANTHROPIC_SEARCH_BASE_URL`)
2. `ANTHROPIC_FOUNDRY_API_KEY` when `CLAUDE_CODE_USE_FOUNDRY` is enabled
3. Anthropic OAuth credentials from `agent.db` (must not expire within 5-minute buffer)
4. Anthropic API-key credentials from `agent.db`
5. Generic Anthropic env fallback: provider key (`ANTHROPIC_FOUNDRY_API_KEY` in Foundry mode, otherwise `ANTHROPIC_OAUTH_TOKEN`/`ANTHROPIC_API_KEY`) + optional `ANTHROPIC_BASE_URL` (`FOUNDRY_BASE_URL` when Foundry mode is enabled)

Related vars:

| Variable                    | Default / behavior                                   |
| --------------------------- | ---------------------------------------------------- |
| `ANTHROPIC_SEARCH_API_KEY`  | Highest-priority explicit search key                 |
| `ANTHROPIC_SEARCH_BASE_URL` | Defaults to `https://api.anthropic.com` when omitted |
| `ANTHROPIC_SEARCH_MODEL`    | Defaults to `anthropic-model-haiku-4-5`                       |
| `ANTHROPIC_BASE_URL`        | Generic fallback base URL for tier-4 auth path       |

### Perplexity OAuth flow behavior flag

| Variable            | Behavior                                                                        |
| ------------------- | ------------------------------------------------------------------------------- |
| `GJC_AUTH_NO_BORROW` | If set, disables macOS native-app token borrowing path in Perplexity login flow |

---

## 4) Python tooling and kernel runtime

| Variable                  | Default / behavior                                                                                                  |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `GJC_PY`                   | Eval backend override: `0`/`bash`=JavaScript only, `1`/`py`=Python only, `mix`/`both`=both; invalid values ignored |
| `GJC_PYTHON_SKIP_CHECK`    | If `1`, skips Python interpreter availability checks (subprocess runner still starts on demand)                     |
| `GJC_PYTHON_INTEGRATION`   | If `1`, opts gated integration tests in (e.g. `python-runner.integration.test.ts`) into running against real Python |
| `GJC_PYTHON_IPC_TRACE`     | If `1`, logs NDJSON frames exchanged with the Python runner subprocess                                              |
| `VIRTUAL_ENV`             | Highest-priority venv path for Python runtime resolution. A project `.env` value selects the interpreter only when it names the project's own `.venv` or `venv` and that directory passes the on-disk check; it still reaches commands |
| `CONDA_PREFIX`            | Conda environment path for Python runtime resolution, used when `VIRTUAL_ENV` selects nothing. A project `.env` value does not select the interpreter; it still reaches commands |

Extra conditional behavior:

- If `BUN_ENV=test` or `NODE_ENV=test`, Python availability checks are treated as OK and warming is skipped.
- Python env filtering denies common API keys and allows safe base vars + `LC_`, `XDG_`, `GJC_` prefixes.

---

## 5) Agent/runtime behavior toggles

| Variable                     | Default / behavior                                                                                 |
| ---------------------------- | -------------------------------------------------------------------------------------------------- |
| `GJC_PLAN_MODEL`              | Ephemeral model-role override for `plan` (CLI `--plan` takes precedence)                           |
| `GJC_MODEL_PRESET_REGISTRY_URL` | HTTPS URL for the signed preset registry `latest.json`. Defaults to the public `Yeachan-Heo/gajae-code-presets` `dev` pointer. Redirects, credentials, non-HTTPS URLs, untrusted keys, and off-namespace content are rejected. |
| `GJC_MODEL_PRESET_REGISTRY_DISABLED` | `1`, `true`, `yes`, or `on` disables registry network refresh and excludes cached registry data without deleting accepted history. Embedded presets and user `models.yml` remain available. |
| `GJC_NO_TITLE`                | If set (any non-empty value), disables auto session title generation on first user message         |
| `GJC_NO_CMUX_RENAME`         | If set (any non-empty value), disables renaming the containing cmux workspace to the current session name |
| `GJC_NO_WEBP`                | `1` or `true` (case-insensitive) keeps WebP out of image re-encoding: results are PNG or JPEG, and a WebP input is re-encoded even when it already fits. Use it for backends that cannot decode WebP (for example llama.cpp's STB loader). Read on every resize; any other value leaves WebP enabled. |
| `NULL_PROMPT`                | If `true`, system prompt builder returns empty string                                              |
| `GJC_BLOCKED_AGENT`           | Blocks a specific subagent type in task tool                                                       |
| `GJC_SUBPROCESS_CMD`          | Overrides subagent spawn command (`gjc` / `gjc.cmd` resolution bypass)                             |
| `GJC_DISABLE_PROJECT_PLUGINS` | Exactly `1` excludes project-scope plugin bundles. A parent session passes this restriction to its inherited SDK children before plugin discovery, even when a shared broker started without it. The child receives a session-only `GJC_SESSION_DISABLE_PROJECT_PLUGINS=1` marker, stripped from replacement broker launches. An operator's process-wide restriction remains in effect across broker recovery. A restricted parent refuses context verification with `unsupported_project_plugin_policy` if the broker lacks `inherited_project_plugin_policy_v1`. The broker also requires the parent host to advertise this capability before requesting context: older parents cannot report whether the restriction applies. Enrollment alone is unaffected. Restart the parent host and update the broker and child host together; V1/V2 context support alone is insufficient. |
| `GJC_SDK_BROKER_AUTOSTART` | `0` puts SDK clients in attach-only mode: `gjc sdk session`, `gjc sdk search`, `gjc sdk spawn` and `gjc mcp-serve` attach to a live broker for the agent directory and never start, retire or restart one; with no live broker they fail with `broker_unavailable`. Any other value, or unset, keeps autostart. `--attach-only` is the per-invocation flag form. Set it for every client when a host supervises its own broker (for example a system service); the broker entrypoints ignore it. |
| `GJC_SDK_DISABLE` | Exactly `1` turns off SDK hosting: a top-level session serves no in-process SDK endpoint, so ACP `session/load`/`session/resume`, `gjc sdk session` and the chat daemons cannot reach it through its owner (see [Session ownership](session-ownership.md)). `gjc harness` refuses to start a normal harness child session (`endpoint_unavailable`) and passes the value on to the harness owner it launches. Any other value, including `true`, keeps hosting. A project `.env` cannot set it: a project declaration is removed at startup, the same as `NODE_TLS_REJECT_UNAUTHORIZED`. A launching-shell export is kept unless the project `.env` declares the same value or declares it dynamically. |
| `GJC_BROKER_LIVENESS_HARD_EXIT` | Read by the SDK broker process, which inherits the starting client's environment without the project `.env`. It controls the off-thread publication liveness watchdog. When armed, a worker thread sends the broker `SIGKILL` once the broker's last discovery publication is older than its liveness grace and its event loop has also stopped ticking, which is the case of a discovery fsync or rename that never returns. Exactly `0` disables the watchdog, so no worker starts and only the in-process publication timer remains; that timer cannot run while the thread is blocked. Exactly `1` arms it even under `BUN_ENV=test` or `NODE_ENV=test`. Any other value, or unset, arms it unless `BUN_ENV` or `NODE_ENV` is `test`. While armed, a watchdog worker that fails to start or a full watchdog slot table fails broker startup instead of running unprotected. |
| `GJC_SDK_SERVE_PENDING_CEILING_BYTES` | Queued relay bytes per direction for `gjc sdk serve` (default `8388608` = 8 MiB, minimum `262144`). The `--pending-ceiling` flag wins over it. The value must be plain decimal digits; anything else, or a value below the minimum, is a usage error (`usage_invalid_option_value`) rather than a silent fallback. |
| `GJC_AUTOMATION` | `1`, `true`, `yes`, or `on` (case-insensitive) marks an interactive start as automated, like `CI`: the automatic first-run onboarding selector is not offered, so a scripted launch never stops waiting for a choice. |
| `GJC_TASK_MAX_OUTPUT_BYTES`   | Max captured output bytes per subagent (default `500000`)                                          |
| `GJC_TASK_MAX_OUTPUT_LINES`   | Max captured output lines per subagent (default `5000`)                                            |
| `GJC_FALLBACK_MAX_STAGED_EVENTS` | Positive-integer cap on events staged by the provisional staging transaction before it is rejected as a local overflow (default `10000`, hard ceiling `2000000`). Surrounding whitespace is ignored by the trusted environment resolver. Applies to both managed fallback and ordinary (non-managed lossless) sessions; in non-managed sessions the cap only decides how much reasoning buffers before the batch flushes and streams through. Invalid or non-positive values fall back to the default; values above the ceiling clamp to it with a warning — the staging guard stays bounded. Resolved from trusted environment sources only (process/agent/user config); a project `.env` cannot change these guardrails. |
| `GJC_FALLBACK_MAX_STAGED_BYTES` | Positive-integer byte cap on the provisional staging transaction (default `16777216` = 16 MiB, hard ceiling `1073741824` = 1 GiB). Surrounding whitespace is ignored by the trusted environment resolver. Applies to both managed fallback and ordinary (non-managed lossless) sessions; in non-managed sessions the cap only decides how much reasoning buffers before the batch flushes and streams through; raising it raises peak memory of ordinary runs by delaying that flush. A staged streaming frame is counted once as the message and once as the event's partial snapshot of that message, so a reasoning-heavy turn is charged roughly twice its retained volume — size the cap accordingly. Invalid or non-positive values fall back to the default; values above the ceiling clamp to it with a warning — the staging guard stays bounded. Resolved from trusted environment sources only (process/agent/user config); a project `.env` cannot change these guardrails. |
| `GJC_TIMING`                  | If set (any non-empty value), prints a hierarchical timing-span tree to **stderr** via `logger.printTimings()`. The window is anchored at process start, so `Total` includes runtime bootstrap and static module link/eval costs as well as the boot phases (`cli:installRuntimeGlobals`, `cli:dispatch`, `interactive:init`, `interactive:firstPaint`) under `cli.ts` and `main.ts`. In interactive mode the tree prints once the agent is ready (before the TUI starts); in print mode it prints after the whole prompt batch completes. Print-mode prompts are wrapped in `print:prompt:initial` / `print:prompt:next` spans so each user message shows up as its own row. `GJC_TIMING=x` exits the process with code 0 in interactive mode after booting the TUI through the first transcript paint (`interactive:init` / `interactive:firstPaint` spans), so the total is a full time-to-first-render cold-start measure. |
| `GJC_PACKAGE_DIR`             | Overrides package asset base dir resolution (docs/examples/changelog path lookup)                  |
| `GJC_DISABLE_LSPMUX`             | Canonical lspmux opt-out. A truthy value disables lspmux probing and wrapping; `PI_DISABLE_LSPMUX` is a supported compatibility alias with the same effect. |
| `PI_DISABLE_LSPMUX`              | Supported compatibility alias for `GJC_DISABLE_LSPMUX`; a truthy value also disables lspmux probing and wrapping. |
| `GJC_DISABLE_TELEMETRY`          | Emergency telemetry kill switch. `1`, `true`, `yes`, or `on` disables all telemetry for this process, regardless of `telemetry.enabled`. |
| `SMITHERY_URL`                   | Smithery web URL override (default `https://smithery.ai`)                                          |
| `SMITHERY_API_URL`           | Smithery API base URL override (default `https://api.smithery.ai`)                                 |
| `PUPPETEER_EXECUTABLE_PATH`  | Browser tool Chromium executable override                                                          |
| `LM_STUDIO_BASE_URL`         | Default implicit LM Studio discovery base URL override (`http://127.0.0.1:1234/v1` if unset)       |
| `OMLX_BASE_URL`              | Default implicit oMLX discovery base URL override (`http://127.0.0.1:8080/v1` if unset); only HTTP(S) loopback URLs are accepted to prevent credential forwarding to remote hosts |
| `RAPID_MLX_BASE_URL`         | Default implicit Rapid-MLX discovery base URL override (`http://localhost:8000/v1` if unset); only HTTP(S) loopback URLs are accepted; read from the launching shell or trusted user configuration, never project `.env` |
| `VLLM_BASE_URL`              | Trusted vLLM discovery base URL override (`http://127.0.0.1:8000/v1` if unset); project `.env` values are ignored, and credentialless remote discovery is rejected |
| `SGLANG_BASE_URL`            | Trusted SGLang discovery base URL override (`http://127.0.0.1:30000/v1` if unset); project `.env` values are ignored, and credentialless remote discovery is rejected |
| `OLLAMA_BASE_URL`            | Default implicit Ollama discovery base URL override (`http://127.0.0.1:11434` if unset)            |
| `LLAMA_CPP_BASE_URL`         | Default implicit Llama.cpp discovery base URL override (`http://127.0.0.1:8080` if unset)          |
| `GJC_EDIT_VARIANT`            | Forces edit tool variant (`patch`, `replace`, `vim`, `apply_patch`). The force beats `edit.modelVariants`, `edit.mode`, and automatic model-family routing; invalid values fail fast at startup. `PI_EDIT_VARIANT` is the legacy alias. |
| `GJC_FORCE_IMAGE_PROTOCOL`    | Forces supported image protocol (`kitty`, `iterm2`/`iterm`, `sixel`, `none`) where used            |
| `GJC_ALLOW_SIXEL_PASSTHROUGH` | Allows SIXEL passthrough when `GJC_FORCE_IMAGE_PROTOCOL=sixel`                                      |
| `GJC_NO_PTY`                  | If `1`, disables interactive PTY path for bash tool                                                |
| `GJC_SKIP_NOFILE_CHECK` | macOS only. `1` or `true` (exact spelling) skips the startup check that warns when `ulimit -n` is below `4096`. |
| `GJC_CLEANUP_DEADLINE_MS` | How long a signal, fatal-error, broken-pipe, or `quit()` exit waits for in-flight shutdown cleanup before it exits anyway (default `5000`). Finite values `>= 0` are honored, and values above `2147483647` are lowered to it. Empty, negative, or non-numeric values fall back to the default. |
| `GJC_SESSION_OWNERSHIP` | `off` or `observe` lowers the global `session.ownership.mode` (default `enforce`) for this process; it can never raise the mode. Ignored when it comes from a project `.env`. Broker-launched hosts take the environment of the shell that started the broker, not your current one; use `config.yml` for them. See [Session ownership](session-ownership.md). |
| `GJC_SESSION_CONTEXT_BUDGET_BYTES` | Overrides the synchronous session-context materialization budget in bytes (default `536870912` = 512 MiB, ceiling `8589934592` = 8 GiB). Only a canonical positive-integer value is honored; anything invalid (empty, non-numeric, negative, zero, overflowing a safe integer, or above the ceiling) fail-closes to the 512 MiB default with a warning. Raise it above your measured session size to suppress the `SessionContextTooLargeError` preflight, or lower it to restore the old tight bound. |
| `GJC_PROMPT_IDLE_WAIT_MS` | How long a new prompt keeps retrying while a previous agent run still holds the session (default `30000`). Between attempts the prompt waits for that run to settle, and it fails with `Timed out waiting for prior agent run to finish before prompting.` only when the session is still busy after the interval. It is not a hard bound: a run that takes longer to settle holds the prompt past the interval, and the retry can still succeed. Only a positive safe integer written as plain decimal digits is honored (at most `9007199254740991`); anything else, including `0` or a larger number, uses the default. |

LSP project configuration may control declarative matching, activation, and capabilities, but it cannot define a command, arguments, executable, client factory, initialization options, or opaque server settings. Trusted user-wide configuration outside the project—including the recommended `~/.gjc/agent/lsp.*` files and supported legacy user locations—can override LSP launches and server options; automatic discovery uses trusted external executables and rejects project-owned lexical paths as well as symlink-resolved project binaries.

### Go settings for `gopls`

When GJC starts `gopls`, it drops the Go and cgo settings that the project `.env` declares: every name starting with `GO` or `CGO_`, and `CC`, `CXX`, `FC`, `AR`, `GCCGO` and `PKG_CONFIG`. It also drops the directories that Go takes its settings file and build cache from: `XDG_CACHE_HOME`, and on Windows `APPDATA` and `LOCALAPPDATA`. Go on Windows loads no package without a build cache, so when a project `GOCACHE` or `LOCALAPPDATA` is dropped there and you have not set `LOCALAPPDATA` yourself, `gopls` gets `AppData\Local` in your home directory. A dropped `APPDATA` is replaced by `AppData\Roaming` there, where `go env -w` saves your settings. These project values still apply:

- The build target: `GOOS`, `GOARCH`, `GO386`, `GOAMD64`, `GOARM`, `GOARM64`, `GOMIPS`, `GOMIPS64`, `GOPPC64`, `GORISCV64`, `GOWASM`, `CGO_ENABLED` and `GOEXPERIMENT`.
- The workspace mode: `GO111MODULE` and `GOWORK`.
- Values that only turn something off: `GOPACKAGESDRIVER=off`, `GOPROXY=off` and `GOTOOLCHAIN=local`.

Bash tool commands still receive all of them. Values from the launching shell or a user-owned `.env` file still reach `gopls`, and so do settings saved with `go env -w`; as above, an exported value that the project `.env` repeats is dropped.

This also covers a `gopls` that you start through a wrapper: the `gopls` entry in your LSP config, whatever its command, and any entry where the command or one whole argument is `gopls`, with or without a path or version, such as `go run golang.org/x/tools/gopls@latest`. For any other wrapper, use the `gopls` entry. Other Go-based servers keep the project's settings.

**Module lookups.** These project settings, unless they are empty, may be what keeps private module paths away from Go's public servers:

- `GOPRIVATE`, `GONOPROXY`, `GONOSUMDB`, `GOPROXY`, `GOSUMDB`, or a `GOENV` file, which name the hosts to ask, and `GOAUTH`, which signs in to them. On Windows also `APPDATA`, the directory where Go looks for its settings file, unless it names your own `AppData\Roaming` or you have set `GOENV` yourself.
- `GOROOT` or `GOTOOLCHAIN`, which pick a Go installation that can bring such settings in its own `go.env`.
- `GOMODCACHE`, `GOPATH` (unless you have set `GOMODCACHE` yourself) or `GOPACKAGESDRIVER`, which take modules from somewhere else.
- `GOFLAGS`, which can do the same (`-mod=vendor`, `-modfile`, `-overlay`) or leave out the files that import a private module (`-tags`), and `GOFIPS140` with any value other than `off` or `latest`, which also sets a build tag.

When GJC drops one of them and neither the launching shell nor a user-owned `.env` sets the same name, it gives `gopls` `GOPROXY=off`, `GONOPROXY=none` and a `GOSUMDB` that cannot be reached, also in place of your own. This also stops direct lookups of the modules that your own `GOPRIVATE` names. `gopls` then works with the modules and Go toolchains in your own module cache, and reports imports from other modules with `could not import`. A `gopls` started with `go run golang.org/x/tools/gopls@…` does not start, because `go run` looks its module up each time; install `gopls` instead. To continue, do one of these:

- Set the same name in the launching shell, with a value that differs from the project's, or in `~/.gjc/agent/.env`. If you use `go env -w`, also remove the name from the project `.env`. Your value replaces the project's, so a `GOPRIVATE` of your own must also cover the project's private modules.
- Unless the setting takes modules from somewhere else, run `go mod download` in the project. The bash tool does this with the project's settings, and fills your module cache unless the project also sets `GOMODCACHE` or `GOPATH`.

If `gopls` needs build tags that the project sets through `GOFLAGS`, set `GOFLAGS` yourself as above, or set `buildFlags` in `~/.gjc/agent/lsp.json`. `buildFlags` restores the tags only; module lookups stay off until you set `GOFLAGS`. A `settings` entry replaces GJC's default `gopls` settings, so repeat the ones you want to keep:

```json
{
  "servers": {
    "gopls": {
      "settings": {
        "gopls": {
          "buildFlags": ["-tags=integration"],
          "analyses": { "unusedparams": true, "shadow": true },
          "staticcheck": true,
          "gofumpt": true
        }
      }
    }
  }
}
```

`GJC_NO_PTY` is also set internally when CLI `--no-pty` is used.

---

## 6) Storage and config root paths

`GJC_CONFIG_DIR`, `GJC_CODING_AGENT_DIR`, and `PWD` are consumed via `@gajae-code/utils/dirs` and affect where coding-agent stores data. `GJC_WORKTREE_DIR` is read at launch, before settings load, by `gjc-runtime/launch-worktree.ts`. The `GJC_HARNESS_*` paths are read by `harness-control-plane/storage.ts`.

| Variable              | Default / behavior                                                            |
| --------------------- | ----------------------------------------------------------------------------- |
| `GJC_CONFIG_DIR`       | Config root dirname under home (default `.gjc`)                               |
| `GJC_CODING_AGENT_DIR` | Full override for agent directory (default `~/<GJC_CONFIG_DIR or .gjc>/agent`). `gjc setup hermes --coding-agent-dir <abs-path>` renders it into the coordinator server env so bridge-spawned sessions share that broker; it is distinct from `GJC_COORDINATOR_MCP_STATE_ROOT`, which never selects the agent directory. |
| `PWD`                 | Used when matching canonical current working directory in path helpers        |
| `GJC_WORKTREE_DIR`     | Directory holding `--worktree` launch worktrees (default `{repo}/.worktrees`) |
| `GJC_INSTALL_DIR`      | Directory of the standalone `gjc` binary. `scripts/install.sh` installs into it (default `~/.local/bin`), and so does `scripts/install.ps1` (default `%LOCALAPPDATA%\gjc`). `gjc update` reads it too when it has to choose where the standalone binary goes (the `gjc` it finds is a package-manager shim or wrapper, or it finds none): it installs `<GJC_INSTALL_DIR>/gjc` (`gjc.exe` on Windows) instead of the default. If the shim `gjc update` found on `PATH` is itself `<GJC_INSTALL_DIR>/gjc`, the update is refused with a message that names this variable. That is the only shim check on the destination: when the `PATH` shim lives elsewhere, an existing file at `<GJC_INSTALL_DIR>/gjc` (a wrapper script included) is replaced by the binary, not refused. An empty value counts as unset. See [Install](install.md). |
| `GJC_HARNESS_STATE_ROOT` | State root for `gjc harness` sessions. Default `<cwd>/.gjc/_session-<GJC_SESSION_ID>/state/harness`; with neither this variable nor `GJC_SESSION_ID` set, harness commands fail with `missing_gjc_session_id`. A blank value counts as unset; a relative one resolves against the current directory. `gjc harness start` passes the root it used to the owner process it launches. |
| `GJC_HARNESS_SOCKET_DIR` | Directory for harness control sockets (default `<tmpdir>/gjch<uid>`). The owner creates it with mode `0700`; clients only connect when it is a real directory (not a symlink) owned by this user with mode `0700`. If a socket path under it would exceed 100 bytes, the default directory is used instead. A project `.env` cannot set it. |
| `GJC_HARNESS_ROOT_REGISTRY_DIR` | Directory of the registry files (`<harness-session-id>.json`) that record which state roots each harness session uses (default `<tmpdir>/gjch<uid>/harness-roots`). A project `.env` cannot set it. |

`GJC_WORKTREE_DIR` is a path template. `{repo}` expands to the repository directory name, which keeps one exported value repo-scoped so two repositories that share a branch name never resolve to the same worktree. The default `{repo}/.worktrees` places managed worktrees inside the repository; the bucket must already be ignored by Git. A relative override resolves against the repository's parent directory, so `{repo}.worktrees` adopts an existing sibling bucket and `.worktrees` parks a hidden bucket beside the repository; an absolute value (or a leading `~/`) is used as given. An unset or blank value keeps the default bucket.

```sh
# Reuse an existing <repo>.worktrees convention instead of a second bucket
export GJC_WORKTREE_DIR='{repo}.worktrees'
# Or park every repo's worktrees on one volume, still repo-scoped
export GJC_WORKTREE_DIR='/Volumes/dev/worktrees/{repo}'
```

---

## 7) Shell/tool execution environment

(From `packages/utils/src/procmgr.ts` and coding-agent bash tool integration.)

| Variable                   | Behavior                                                                       |
| -------------------------- | ------------------------------------------------------------------------------ |
| `GJC_BASH_NO_LOGIN`         | Disables login-shell mode; shell args become `['-c']` instead of `['-l','-c']` |
| `PI_BASH_NO_LOGIN`          | Legacy alias fallback for `GJC_BASH_NO_LOGIN`                                  |
| `CLAUDE_BASH_NO_LOGIN`      | Legacy alias fallback for `GJC_BASH_NO_LOGIN`                                  |
| `PI_SHELL_PREFIX`           | Optional command prefix wrapper                                                |
| `CLAUDE_CODE_SHELL_PREFIX`  | Legacy alias fallback for `PI_SHELL_PREFIX`                                    |
| `VISUAL`                   | Preferred external editor command (ignored when declared in a project `.env`)  |
| `EDITOR`                   | Fallback external editor command (ignored when declared in a project `.env`)   |

Current implementation: `GJC_BASH_NO_LOGIN` is resolved first, then the `PI_BASH_NO_LOGIN` and `CLAUDE_BASH_NO_LOGIN` aliases above. It is boolean-like: only `1`/`Y`/`TRUE`/`YES`/`ON` (case-insensitive) enable it, so an explicit `GJC_BASH_NO_LOGIN=0` keeps the login shell even when a legacy alias is truthy. The spawned shell no longer injects `CI`; an inherited `CI` is passed through unchanged. The shell prefix is read from `PI_SHELL_PREFIX`/`CLAUDE_CODE_SHELL_PREFIX` only; `GJC_SHELL_PREFIX` is not currently honored.

---

## 8) UI/theme/session detection (auto-detected env)

These are read as runtime signals; they are usually set by the terminal/OS rather than manually configured.

| Variable                                                                                                           | Used for                                                  |
| ------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------- |
| `COLORTERM`, `TERM`, `WT_SESSION`                                                                                  | Color capability detection (theme color mode)             |
| `COLORFGBG`                                                                                                        | Terminal background light/dark auto-detection             |
| `TERM_PROGRAM`, `TERM_PROGRAM_VERSION`, `TERMINAL_EMULATOR`                                                        | Terminal identity in system prompt/context                |
| `KDE_FULL_SESSION`, `XDG_CURRENT_DESKTOP`, `DESKTOP_SESSION`, `XDG_SESSION_DESKTOP`, `GDMSESSION`, `WINDOWMANAGER` | Desktop/window-manager detection in system prompt/context |
| `KITTY_WINDOW_ID`, `TMUX_PANE`, `TERM_SESSION_ID`, `WT_SESSION`                                                    | Stable per-terminal session breadcrumb IDs                |
| `SHELL`, `ComSpec`, `TERM_PROGRAM`, `TERM`                                                                         | System info diagnostics                                   |
| `APPDATA`, `XDG_CONFIG_HOME`                                                                                       | lspmux config path resolution                             |
| `HOME`                                                                                                             | Path shortening in command UI                         |

---

## 9) TUI runtime flags (shared package, affects coding-agent UX)

| Variable                  | Behavior                                                                              |
| ------------------------- | ------------------------------------------------------------------------------------- |
| `GJC_NOTIFICATIONS`       | `0` suppresses automatic managed delivery of asks, turn content, and idle markers at startup. [`/notify on`](./sdk.md#local-notify) can override it for the current session only, subject to normal eligibility and provider or token requirements. `1` explicitly enables the generic current-session path even without a globally configured adapter. |
| `GJC_NOTIFICATIONS_TOKEN` | An explicit generic current-session opt-in token. It has the same runtime precedence as `GJC_NOTIFICATIONS=1`; it does not supply or override global Telegram credentials. |
| `GJC_NOTIFICATIONS_STREAM` | `1` forces live assistant-output streaming for this process; `0` / `off` / `false` disables it. Unset or unknown values defer to the global `notifications.telegram.streaming.enabled` preference, which defaults to `true` and activates durable streaming only for a configured Telegram adapter. |
| `GJC_NOTIFICATIONS_STREAM_INTERVAL_MS` | Minimum interval between live Telegram stream edits; defaults to `500` and clamps to at least `200`. |
| `GJC_NOTIFICATIONS_TURN_MAX` | Optional finalized turn-text cap for notification streaming; defaults to the bounded full-turn ceiling for split-capable clients. |
| `GJC_NOTIFY`              | `off` / `0` / `false` disables notification controls and completion notifications for this process. Neither `/notify on` nor explicit environment opt-in can override it. Global config is untouched and child processes inherit it. [SDK lifecycle sessions](./sdk.md#local-notify) still publish their identity header under either opt-out. Use it for non-interactive runs (`gjc -p --no-session`) that must remain silent. |
| `GJC_TUI_WRITE_LOG`        | If set, logs TUI writes to file                                                       |
| `GJC_HARDWARE_CURSOR`      | If `1`, enables hardware cursor mode                                                  |
| `GJC_CLEAR_ON_SHRINK`      | If `1`, replays contracted frames to clear empty rows. This opt-in may erase native terminal scrollback, including pre-TUI/shell history that cannot be reconstructed; the default keeps the frontier and may leave spacer gaps. |
| `GJC_DEBUG_REDRAW`         | If `1`, enables redraw debug logging                                                  |
| `GJC_TUI_DEBUG`            | If `1`, enables deep TUI debug dump path                                              |
| `GJC_FORCE_IMAGE_PROTOCOL` | Forces terminal image protocol detection (`kitty`, `iterm2`/`iterm`, `sixel`, `none`) |
| `GJC_TUI_DISABLE_OSC11_POLL` | If `1`, stops the 2-second OSC 11 background-color re-query for terminals that never send Mode 2031 notifications. The startup query and Mode 2031 notifications are unaffected. Without it, interactive mode already skips the poll when `theme.dark` and `theme.light` name the same theme or a theme was picked explicitly. With it, a mid-session terminal background change is not followed on terminals without Mode 2031. |
| `GJC_TUI_KEYBOARD_PROTOCOL` | Enhanced keyboard input (Kitty keyboard protocol + xterm modifyOtherKeys). Enabled by default; set `0` / `false` to leave the keyboard in its default mode. GJC automatically skips the modifyOtherKeys fallback on Windows and Apple Terminal because it breaks CJK/Hangul IME composition there; use the full opt-out for other affected terminals such as Android Termius. |
| `GJC_TUI_SYNCHRONIZED_OUTPUT` | Synchronized-output framing (`CSI ?2026h/l`) is enabled by default. Set `0` / `false` / `off` / `no` before starting or restarting GJC to remove that framing for terminal parsers that render it incorrectly. This is a process-wide compatibility and diagnostic switch, not tmux/Byobu client detection or per-client negotiation. Disabling it may expose visible tearing; return to the default after diagnosis unless the client requires the workaround. |
| `GJC_TUI_WIDTH_SETTLE_MS` | Trailing debounce in ms before the full repaint that repairs the transcript after a terminal width change (default `1000`; `0` turns the settled repair off). Read once when the TUI starts. A negative or non-numeric value falls back to the default. `PI_TUI_WIDTH_SETTLE_MS` is the legacy alias. |
| `GJC_TUI_IME_CURSOR` | Shows the cursor as a steady block at the input position, so CJK IME candidate windows anchor to the text being composed. When the hardware cursor is shown, the flag only sets the block shape. When the hardware cursor is hidden, the block is still shown. On by default on macOS and off elsewhere. `1` / `y` / `yes` / `true` / `on` (case-insensitive, surrounding whitespace trimmed) turns it on; any other non-empty value, such as `0`, turns it off; an empty or whitespace-only value keeps the platform default. Read once when the TUI starts. Whether the hardware cursor is shown comes from the `showHardwareCursor` setting in interactive sessions (default on), and that setting overrides `GJC_HARDWARE_CURSOR`. The env var applies only where no setting is passed. |

---

## 10) Commit generation controls

| Variable                  | Behavior                                                            |
| ------------------------- | ------------------------------------------------------------------- |
| `GJC_COMMIT_TEST_FALLBACK` | If `true` (case-insensitive), force commit fallback generation path |
| `GJC_COMMIT_NO_FALLBACK`   | If `true`, disables fallback when agent returns no proposal         |
| `GJC_COMMIT_MAP_REDUCE`    | If `false`, disables map-reduce commit analysis path                |
| `DEBUG`                   | If set, commit agent error stack traces are printed                 |

---

## 11) ACP permission handling

| Variable | Values | Default | Behavior |
| --- | --- | --- | --- |
| `GJC_ACP_PERMISSION_MODE` | `prompt`, `auto`, `always-allow` | `prompt` | Controls whether ACP tool calls use the client's permission prompt or the SDK allow policy. `auto` and `always-allow` both allow gated tool calls without prompting. Invalid values fail safely to `prompt`. A value that comes from a project `.env` is ignored, including one the project builds from another variable. A launching-shell value is kept when the project declares a different value or references a variable that does not hold the same mode; a declaration in any other expanded form (such as `${NAME:-value}`) is treated as the source and falls back to `prompt`. |
| `GJC_ACP_ABORT_SCOPE` | `turn`, `owned` | `turn` | Selects the C04 terminal-abort scope for ACP `session/cancel`. `turn` (the default) aborts only the active turn and leaves owned work running so its completion can resume the root worker; `owned` also stops exact owned subagents and background tasks. Invalid values fail safely to `turn`. |

ACP client metadata at `_meta.gjc.permissionHandling` takes precedence when the client supplies that field; the process environment is the fallback. The same precedence applies to the cancel scope: `_meta.gjc.abortScope` on the `session/cancel` notification wins over `GJC_ACP_ABORT_SCOPE` (when `_meta.gjc.abortScope` is present but invalid, the value fails safe to `turn` and the environment fallback is not consulted). JetBrains Air custom agents can set the fallback per agent in `acp.json`:

```json
{
  "agent_servers": {
    "Gajae-Local-Opus": {
      "command": "/absolute/path/to/gjc",
      "args": ["acp", "--mpreset", "opus-codex"],
      "env": {
        "GJC_ACP_PERMISSION_MODE": "always-allow"
      }
    }
  }
}
```

Use `always-allow` only for workspaces and tool configurations you trust. It removes the approval boundary for gated shell, monitor, eval, delete, and move operations. Changes apply to newly launched ACP agent processes.
GJC does not expose a separate ACP `--yolo` flag.

See [External control readiness](./external-control-readiness.md#jetbrains-air-custom-agent) for the Air setup flow.

---

## 12) Devin CLI provider (ACP)

| Variable | Values | Default | Behavior |
| --- | --- | --- | --- |
| `GJC_DEVIN_CLI_PATH` | executable path | `devin` on `PATH` | Executable GJC spawns as `<path> acp`. Use it when the Devin CLI is installed outside `PATH`. |
| `GJC_DEVIN_PERMISSION_MODE` | `allow`, `deny` | `allow` | How GJC answers Devin's ACP permission requests for Devin's own tool calls. `allow` grants `allow_once`; a request that offers none is answered `cancelled`, because GJC never grants a persistent approval on its own. `deny` selects `reject_once`/`reject_always`. Invalid values fail closed to `deny`. |

Devin authentication lives entirely in the Devin CLI (`devin auth login`, or `WINDSURF_API_KEY` for enterprise builds); GJC stores no Devin credential. Set both variables in the launching shell or a user/agent `.env` file. A repository `.env` cannot select the executable or loosen the permission mode; do not rely on it to set the mode. See [Devin CLI provider (ACP)](./devin-provider.md) for the integration boundary, model discovery, and billing.

---

## 12b) Host-terminal agent status

| Variable | Values | Default | Behavior |
| --- | --- | --- | --- |
| `GJC_HOST_STATUS` | `terax` | unset | Opts the interactive TUI into per-turn agent status markers (`ESC ] 777 ; notify;Terax;gjc;<working\|attention\|finished> BEL`). Unset, or set to anything else, emits no bytes. `777;notify` is the rxvt notification extension: Ghostty and cmux raise a desktop notification for it, so the marker is opt-in rather than sniffed. A host opts in by exporting this from its shell integration. |

Herdr exports the following into its panes and terminals; GJC reads them to report its lifecycle (`idle`, `working`, `blocked`) without any opt-in. See [Terminal app integrations → Herdr](./terminal-app-integrations.md#herdr).

| Variable | Set by | Behavior |
| --- | --- | --- |
| `HERDR_ENV` | Herdr TUI | `1` marks a Herdr TUI pane and enables `herdr pane report-agent` reporting (with `HERDR_PANE_ID`). |
| `HERDR_PANE_ID` | Herdr TUI | Pane id passed to the `herdr` CLI. Must be an opaque identifier (`[A-Za-z0-9][A-Za-z0-9._:-]{0,127}`); anything else disables reporting. |
| `HERDR_BIN_PATH` | Herdr TUI | `herdr` binary to run. When unset, GJC resolves `herdr` from `PATH`; when neither resolves, nothing is reported. |
| `HERDR_SOCKET_PATH` | Herdr TUI | Herdr server socket, passed through to the `herdr` CLI. |
| `HC_TERMINAL_ID` | Herdr desktop app (herdr-core) | When set and stdout is a TTY, interactive sessions write OSC 7501 status reports (`state=<idle\|working\|blocked>:app=gjc`) and retract them with `state=clear` on exit. |
| `GJC_HERDR_PANE_OWNER` | GJC | Written by the session that claims a Herdr TUI pane and inherited by its children, so a nested `gjc` stays silent. Internal; do not set it by hand. |

---

## 12c) Antigravity CLI provider (ACP)

| Variable | Values | Default | Behavior |
| --- | --- | --- | --- |
| `GJC_AGY_CLI_PATH` | executable path | `agy` on `PATH` | Executable GJC spawns as `<path> acp`. Use it when Google Antigravity CLI (`agy`) is installed outside `PATH`. |
| `GJC_AGY_MODE` | `bridge`, `agent` | `bridge` | Selects Inverted MCP Tool-Yield ACP Bridge (`bridge`, running GJC's own tools, permissions, system prompt, and maintenance calls) vs native Antigravity agent execution (`agent`, like `devin-acp`). |
| `GJC_AGY_PERMISSION_MODE` | `allow`, `deny` | `allow` | How GJC answers ACP `session/request_permission` prompts (`allow` grants `allow_once`; `deny` selects `reject_once`/`reject_always`; unknown values fail closed to `deny`). |

Antigravity authentication stays inside `agy` itself; GJC stores no Antigravity credential. Set all three variables in the launching shell or a user/agent `.env` file. A repository `.env` cannot select the executable or the mode, or loosen the permission mode; do not rely on it to set the permission mode. See [Antigravity CLI provider (ACP)](./antigravity-acp-provider.md) for details on the bridge architecture, `/model` role bindings, and troubleshooting.

---

## 13) Removed ingress modes

`--mode rpc`, `--mode rpc-ui`, and `--mode bridge` have been removed. The retired bridge-prefixed variables and `GJC_RPC_EMIT_TITLE` are not runtime configuration variables. Use the [SDK machine interface](./sdk.md) for external machine control.

---

## Security-sensitive variables

Treat these as secrets; do not log or commit them:

- Provider/API keys and OAuth/bearer credentials (all `*_API_KEY`, `*_TOKEN`, OAuth access/refresh tokens)
- Cloud credentials (`AWS_*`, `GOOGLE_APPLICATION_CREDENTIALS` path may expose service-account material)
- Search/provider auth vars (`EXA_API_KEY`, `BRAVE_API_KEY`, `PERPLEXITY_API_KEY`, Anthropic search keys)
- Foundry mTLS material (`CLAUDE_CODE_CLIENT_CERT`, `CLAUDE_CODE_CLIENT_KEY`, `NODE_EXTRA_CA_CERTS` when it points to private CA bundles)
- Credential-root redirects (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`) — not secrets themselves, but they select which account's credential file the import path reads

Python runtime also explicitly strips many common key vars before spawning kernel subprocesses (`packages/coding-agent/src/eval/py/runtime.ts`).
