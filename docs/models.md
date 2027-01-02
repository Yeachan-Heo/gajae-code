# Model and Provider Configuration (`models.yml`)

This document describes how the coding-agent currently loads models, applies overrides, resolves credentials, and chooses models at runtime.

## What controls model behavior

Primary implementation files:

- `src/config/config-hot-reload.ts`: interactive configuration watching, snapshot validation, and lifecycle cleanup
- `src/config/model-registry.ts` — loads embedded + signed-registry + custom models, provider overrides, runtime discovery, auth integration
- `src/config/model-resolver.ts` — parses model patterns and selects models for the default and agent roles
- `src/config/settings-schema.ts` — model-related settings (`modelRoles`, provider transport preferences)
- `src/session/auth-storage.ts` — API key + OAuth resolution order
- `packages/ai/src/models.ts` and `packages/ai/src/types.ts` — built-in providers/models and `Model`/`compat` types

## Config file location and legacy behavior

Default config path:

- `~/.gjc/agent/models.yml`

Legacy behavior still present:

- If `models.yml` is missing and `models.json` exists at the same location, it is migrated to `models.yml`.
- Explicit `.json` / `.jsonc` config paths are still supported when passed programmatically to `ModelRegistry`.

## Editing configuration in an open session

On Linux, foreground interactive sessions watch the resolved user `config.yml` and
`models.yml` paths. Saving either file schedules a validated reload; no restart,
provider discovery request, or explicit preset reselection is required. Atomic
editor saves are supported.

Automatic reload requires verified private directory ownership and permissions.
macOS and Windows do not yet have equivalent permission verification, so automatic
reload is disabled on those platforms. Restart the session after editing either file.

Changes apply between requests, not during a streamed response. The active
preset's new mappings apply to subsequent requests and delegated work; explicit
session model or role overrides remain authoritative. Choose a durable default through
`/model` → default or `gjc --mpreset <name> --default`. These operations commit
`modelProfile.default` and its versioned `modelProfile.ownership` record together;
do not edit the default projection independently once an ownership record exists.
A conflicting projection is rejected rather than silently choosing either profile.
The status line and open model selector refresh after the runtime accepts the change.

Invalid YAML, invalid settings, or removal of an active preset or required model
rejects the change with a visible diagnostic. The accepted runtime configuration
remains in use until the file is repaired. Deleting an already accepted config
file is also rejected rather than silently resetting the running session.
Reloading does not rewrite configuration files or persist session overrides.

This is configuration reload, not process or extension reload. Startup-only
services such as MCP processes, extension code, and notification daemons still
require a restart. Project configuration precedence is preserved, but project
file watching and automatic reload in ACP, SDK, print, and background hosts are
not enabled by this feature. A session without an active preset does not acquire
one merely because a custom preset exists on disk.

## `models.yml` shape

```yaml
providers:
  <provider-id>:
    # provider-level config
equivalence:
  overrides:
    <provider-id>/<model-id>: <canonical-model-id>
  exclude:
    - <provider-id>/<model-id>
```

`provider-id` is the canonical provider key used across selection and auth lookup.

`equivalence` is optional and configures canonical model grouping on top of concrete provider models:

- `overrides` maps an exact concrete selector (`provider/modelId`) to an official upstream canonical id
- `exclude` opts a concrete selector out of canonical grouping

## Provider-level fields

```yaml
providers:
  my-provider:
    baseUrl: https://api.example.com/v1
    apiKey: MY_PROVIDER_API_KEY
    api: openai-completions
    headers:
      X-Team: platform
    authHeader: true
    auth: apiKey
    disableStrictTools: false  # set true for Anthropic-compatible endpoints that reject the strict field
    cacheRetention: short  # none | short | long; model entries and modelOverrides can override this
    discovery:
      type: ollama
    modelOverrides:
      some-model-id:
        name: Renamed model
        cacheRetention: long
    models:
      - id: some-model-id
        name: Some Model
        api: openai-completions
        reasoning: false
        input: [text]
        cost:
          input: 0
          output: 0
          cacheRead: 0
          cacheWrite: 0
        contextWindow: 128000
        maxTokens: 16384
        headers:
          X-Model: value
        cacheRetention: none
        thinking:
          minLevel: low
          maxLevel: xhigh
          mode: effort
          defaultLevel: high
          levels: [low, medium, high, xhigh]
        compat:
          supportsStore: true
          supportsDeveloperRole: true
          supportsReasoningEffort: true
          maxTokensField: max_completion_tokens
          openRouterRouting:
            only: [anthropic]
          vercelGatewayRouting:
            order: [anthropic, openai]
          extraBody:
            gateway: m1-01
            controller: mlx
modelBindings:
  modelRoles:
    default: my-provider/some-model-id:high
  agentModelOverrides:
    executor: my-provider/some-model-id
```

### Allowed provider/model `api` values

- `openai-completions`
- `openai-responses`
- `openai-codex-responses`
- `azure-openai-responses`
- `bedrock-converse-stream`
- `anthropic-messages`
- `google-generative-ai`
- `google-vertex`
- `ollama-chat`
- `cursor-agent`
- `devin-acp`
- `antigravity-acp`
- `kiro-codewhisperer-stream`


### First-class DeepInfra, Azure OpenAI, and Amazon Bedrock examples

Azure OpenAI uses canonical OpenAI model IDs in GJC and resolves those IDs to Azure deployment names at request time. Set `AZURE_OPENAI_DEPLOYMENT_NAME_MAP` to avoid assuming model id equals deployment name:

```yaml
providers:
  azure-openai:
    baseUrl: https://my-resource.openai.azure.com/openai/v1
    apiKeyEnv: AZURE_OPENAI_API_KEY
    api: azure-openai-responses
    models:
      - id: gpt-4.1
      - id: o3
```

```sh
export AZURE_OPENAI_DEPLOYMENT_NAME_MAP='gpt-4.1=gpt-41-prod,o3=o3-reasoning-prod'
```

DeepInfra is available as the first-class `deepinfra` provider. It uses DeepInfra's OpenAI-compatible Chat Completions endpoint and reads `DEEPINFRA_API_KEY` when no explicit config key is provided. Set `serviceTier: priority` in GJC config or use the runtime service-tier controls to send DeepInfra's `service_tier: "priority"` request field for supported models:

```yaml
providers:
  deepinfra:
    baseUrl: https://api.deepinfra.com/v1/openai
    apiKeyEnv: DEEPINFRA_API_KEY
    api: openai-completions
    models:
      - id: deepseek-ai/DeepSeek-V3.2
```

#### `/fast` provider support

`/fast on` only shows `⚡` when GJC will put a fast/priority field on the selected provider's wire request:

| Provider ID | Wire request | Notes |
|---|---|---|
| `openai` | `service_tier: "priority"` | OpenAI renamed Priority processing to [Fast mode](https://developers.openai.com/api/docs/guides/fast-mode); `priority` remains an accepted alias. For API-key requests, the response `service_tier` reports the tier actually used and may be `default` after a ramp-rate downgrade. |
| `openai-codex` | `service_tier: "priority"` | ChatGPT-authenticated Codex handles Fast through server-side routing. A final response value of `service_tier: "default"` does not show that Fast was ignored or downgraded. |
| `anthropic` | `speed: "fast"` plus `fast-mode-2026-02-01` beta | Direct Claude API only. Anthropic's [Fast mode](https://platform.claude.com/docs/en/build-with-claude/fast-mode) is model- and account-gated; unsupported or unavailable requests can fall back after a provider rejection. Bedrock, Vertex, and Microsoft Foundry do not support it. |
| `deepinfra` | `service_tier: "priority"` | Sent only for the first-class `deepinfra` provider ID and only with the `priority` tier. |
| `opencodex` | `service_tier: "priority"` | First-class OpenCodex discovery opts in automatically; OpenCodex Fast Mode must remain `Auto` for client passthrough. When OpenCodex uses ChatGPT authentication, a final `service_tier: "default"` is not downgrade evidence. |

Custom OpenAI-compatible providers remain fail-closed for `priority`, `flex`, and `scale` unless their provider or model configuration explicitly sets `compat.supportsServiceTier: true`. Ultrafast is separate: only models that explicitly set `compat.supportsUltrafastTier: true` send that tier, and this flag does not enable the other service tiers.

```yaml
providers:
  my-openai-proxy:
    baseUrl: http://proxy.example/v1
    api: openai-responses
    compat:
      supportsServiceTier: true
```

Without that capability, `/fast status` shows `off` even when the session retains an unscoped `priority` intent. The `⚡` indicator means that GJC sends the provider's fast request field. API-key providers may report a downgrade in their response; ChatGPT-authenticated Codex and OpenCodex route Fast server-side and cannot be verified from the final `service_tier` value.

Amazon Bedrock uses the native `bedrock-converse-stream` transport and AWS credential chain auth. Do not put AWS access keys in `models.yml`; configure `AWS_REGION` / `AWS_PROFILE` or standard static AWS credential environment variables instead:

```yaml
providers:
  amazon-bedrock:
    baseUrl: https://bedrock-runtime.us-east-1.amazonaws.com
    api: bedrock-converse-stream
    models:
      - id: us.anthropic.claude-opus-4-6-v1
      - id: anthropic.claude-3-5-sonnet-20241022-v2:0
```

### Coding-plan provider presets

For supported coding-plan providers, prefer presets so the API type, base URL, environment variable, model catalog, discovery behavior, and compatibility flags are written together:

```sh
gjc setup provider --preset minimax
gjc setup provider --preset minimax-cn
gjc setup provider --preset glm
gjc setup provider --preset alibaba-token-plan
gjc setup provider --preset cline-pass
gjc setup provider --preset commandcode-goat
gjc setup provider --preset ionet
gjc setup provider --preset runcrate
gjc setup provider --preset cloudgpu
gjc setup provider --preset cheaper-inference
gjc setup provider --preset standardcompute
gjc setup provider --preset uberllm
gjc setup provider --preset requesty
gjc setup provider --preset aigrow
gjc setup provider --preset llmtr
gjc setup provider --preset worldrouter
gjc setup provider --preset teamorouter
gjc setup provider --preset atlara
gjc setup provider --preset impact-relay
gjc setup provider --preset airub
gjc setup provider --preset straitly
gjc setup provider --preset hopscotch
gjc setup provider --preset morse
gjc setup provider --preset kunavo
gjc setup provider --preset bf16
gjc setup provider --preset xindu
gjc setup provider --preset droprouter
gjc setup provider --preset flatkey
gjc setup provider --preset gmicloud
gjc setup provider --preset haryai
gjc setup provider --preset voight
gjc setup provider --preset nodecode
gjc setup provider --preset oaklm
gjc setup provider --preset infron
gjc setup provider --preset trustedrouter
gjc setup provider --preset aiapi-network
gjc setup provider --preset quicksilverpro
gjc setup provider --preset wafer
```

The same presets are available inside the TUI:

```text
/provider add --preset minimax
/provider add --preset glm
/provider add zai
/provider add --preset alibaba-token-plan
/provider add --preset cline-pass
/provider add --preset commandcode-goat
/provider add --preset ionet
/provider add --preset runcrate
/provider add --preset cloudgpu
/provider add --preset cheaper-inference
/provider add --preset standardcompute
/provider add --preset uberllm
/provider add --preset requesty
/provider add --preset aigrow
/provider add --preset llmtr
/provider add --preset worldrouter
/provider add --preset teamorouter
/provider add --preset atlara
/provider add --preset impact-relay
/provider add --preset airub
/provider add --preset straitly
/provider add --preset hopscotch
/provider add --preset morse
/provider add --preset kunavo
/provider add --preset bf16
/provider add --preset xindu
/provider add --preset droprouter
/provider add --preset flatkey
/provider add --preset gmicloud
/provider add --preset haryai
/provider add --preset voight
/provider add --preset nodecode
/provider add --preset oaklm
/provider add --preset infron
/provider add --preset trustedrouter
/provider add --preset aiapi-network
/provider add --preset quicksilverpro
/provider add --preset wafer
```

By default, presets write `models.yml` entries that reference documented environment variable names (`MINIMAX_CODE_API_KEY`, `MINIMAX_CODE_CN_API_KEY`, `ZAI_API_KEY`, `ALIBABA_TOKEN_PLAN_API_KEY`, `CLINE_API_KEY`, `CMD_API_KEY`, `IONET_API_KEY`, `RUNCRATE_API_KEY`, `CLOUDGPU_API_KEY`, `CHEAPER_INFERENCE_API_KEY`, `STANDARDCOMPUTE_API_KEY`, `UBERLLM_API_KEY`, `REQUESTY_API_KEY`, `AIGROW_API_KEY`, `LLMTR_API_KEY`, `WORLDROUTER_API_KEY`, `TEAMOROUTER_API_KEY`, `ATLARA_API_KEY`, `IMPACT_API_KEY`, `AIRUB_API_KEY`, `STRAITLY_API_KEY`, `HOPSCOTCH_API_KEY`, `MORSE_API_KEY`, `KUNAVO_API_KEY`, `BF16_API_KEY`, `XINDU_API_KEY`, `DROPROUTER_API_KEY`, `FLATKEY_API_KEY`, `GMI_API_KEY`, `HARYAI_API_KEY`, `VOIGHT_API_KEY`, `NODECODE_API_KEY`, `OAKLM_API_KEY`, `INFRON_API_KEY`, `TRUSTEDROUTER_API_KEY`, `AI_API_KEY`, `QUICKSILVERPRO_API_KEY`, or `WAFER_API_KEY`). This default setup does not store or validate a secret. Explicitly supplying a literal key uses the credential store instead. The GLM preset aliases (`glm`, `zai`, `z-ai`) write an OpenAI-compatible custom provider named `glm-proxy` and do not replace the first-class `zai` provider. The Alibaba Token Plan preset (aliases: `alibaba`, `token-plan`) writes an OpenAI-compatible custom provider named `alibaba-token-plan` with per-model API routing. The ClinePass preset (aliases: `clinepass`, `cline`) does not hardcode models: Cline's inference API has no working `/models` route, so GJC follows Cline's own catalog-generation source and fetches the live `cline-pass` provider catalog from `https://models.dev/api.json`. The Command Code GOAT preset (aliases: `commandcode`, `command-code`, `goat`) fetches its live `/provider/v1/models` catalog, keeps every current or future model—including Claude-named IDs—on the provider's documented OpenAI-compatible `/chat/completions` transport, and requires a fixed harmless inference entitlement probe before login persistence. The IO Intelligence preset (aliases: `io-net`, `io-intelligence`) writes an OpenAI-compatible custom provider named `ionet` for [IO Intelligence](https://io.net) by io.net; model ids are `org/name` pairs discovered live from the endpoint's `/models` route, so no models are hardcoded. The Runcrate preset (alias: `runcrate-ai`) writes an OpenAI-compatible custom provider named `runcrate` for [Runcrate](https://www.runcrate.ai); model ids are `vendor/model` pairs discovered live from the public `/v1/models` route (only rows whose `output_modalities` is text, so image, audio, video and embedding models are not offered for chat), and streamed reasoning arrives in `reasoning_content`. The CloudGPU preset (alias: `cloudgpu-app`) writes an OpenAI-compatible custom provider named `cloudgpu` for [CloudGPU](https://cloudgpu.app); model ids are plain slugs such as `deepseek-v4.1-flash` or `kimi-k3` discovered live from the public `/v1/models` route, so no models are hardcoded. Discovery sets `discovery.outputModalities` and `discovery.inputModalities` to `[text]`, so a row is admitted only when both advertised modality lists are text. Text output alone would still admit transcription rows, whose input is audio, and text input alone would still admit image and audio-output rows. The preset disables the `developer` role (some models behind the gateway reject it and accept `system`), and streamed reasoning arrives in `reasoning_content`. The Cheaper Inference preset (alias: `cheaperinference`) writes an OpenAI-compatible custom provider named `cheaper-inference` for [Cheaper Inference](https://cheaperinference.com), an OpenAI-compatible LLM gateway; model ids are plain slugs such as `gpt-5.4-mini` or `deepseek-v4-flash` discovered live from the authenticated `/v1/models` route, so no models are hardcoded. The Standard Compute preset (alias: `standard-compute`) writes an OpenAI-compatible custom provider named `standardcompute` for [Standard Compute](https://standardcompute.com), an OpenAI-compatible gateway that routes each request to the cheapest capable model; model ids are discovered live from the public `/v1/models` route, including the routed `StandardCompute` id and `vendor/model` ids for pinning one model, so no models are hardcoded. The MartLLM preset (aliases: `martllm`, `uberllm-dev`; formerly UberLLM, so the id, provider name and `UBERLLM_API_KEY` stay the same and existing `models.yml` entries keep working) writes an OpenAI-compatible custom provider named `uberllm` for [MartLLM](https://martllm.com/?ref=agent:gajae-code), an OpenAI-compatible gateway at `https://api.martllm.com/v1`; model ids are `vendor/model` pairs such as `deepseek/deepseek-v4-flash` or `anthropic/claude-sonnet-5` discovered live from the public `/v1/models` route (only rows whose `output_modalities` is text), so no models are hardcoded. The Requesty preset (alias: `requesty-ai`) writes an OpenAI-compatible custom provider named `requesty` for [Requesty](https://www.requesty.ai), an OpenAI-compatible LLM gateway that routes to first-party providers; the preset seeds a short list of `vendor/model` ids (`openai/gpt-5.4`, `openai/gpt-5.4-mini`, `anthropic/claude-sonnet-5-5`, `anthropic/claude-opus-5-5`, `google/gemini-3.6-flash`) instead of live discovery, because Requesty's `/v1/models` catalog is larger than the 1 MB models-list limit. Any other id from https://www.requesty.ai/models can be added with `--model`. The LLMTR preset (alias: `llmtr-com`) writes an OpenAI-compatible custom provider named `llmtr` for [LLMTR](https://llmtr.com), an OpenAI-compatible gateway; model ids are `vendor/model` pairs such as `qwen/qwen3.8-flash` discovered live from the public `/v1/models` route, so no models are hardcoded. The Atlara preset (alias: `atlara-ai`) writes an OpenAI-compatible custom provider named `atlara` for [Atlara](https://atlara.ai), a local-first, OpenAI-compatible AI API; model ids are case-sensitive names such as `DeepSeek-V4.1-Flash` or `GLM-5.3` discovered live from the authenticated `/v1/models` route, so no models are hardcoded. The airub preset (alias: `airub-ru`) writes an OpenAI-compatible custom provider named `airub` for [airub](https://airub.ru), an API available from Russia with one key for GPT, Claude and Grok models. The preset seeds fixed model ids with per-model API routing instead of live discovery, because airub serves some GPT models only on the Responses API ([airub docs](https://airub.ru/docs/clients/github-copilot), in Russian): `gpt-5.4` and `gpt-6.2-astra` use `openai-responses`, and the other ids (`gpt-5.5`, `gpt-5.4-mini`, `claude-sonnet-5-5`, `grok-4.7` and the rest) use `openai-completions`. The preset also sets `compat.supportsReasoningEffort`, because airub accepts `reasoning_effort` (Chat Completions) and `reasoning.effort` (Responses) for these models ([airub docs](https://airub.ru/docs/reasoning), in Russian), so `/effort` levels stay selectable. The Straitly preset (alias: `straitly-ai`) writes an OpenAI-compatible custom provider named `straitly` for [Straitly](https://straitly.ai), an OpenAI-compatible AI gateway with one key for Claude, GPT, Gemini, DeepSeek, Qwen and more; model ids such as `claude-sonnet-5-5`, `z-ai/glm-5.3` or `deepseek/deepseek-v4-1-flash-1017` are discovered live from the public `/v1/models` route, so no models are hardcoded. The Hopscotch preset (aliases: `hopscotch-labs`, `hopscotchlabs`) writes an OpenAI-compatible custom provider named `hopscotch` for [Hopscotch](https://hopscotchlabs.ai), an OpenAI-compatible LLM router ([docs](https://docs.hopscotchlabs.ai/integrations/overview)); model ids are pinned `provider/model` pairs. The preset seeds a short list (`z-ai/glm-5.3`, `moonshot-kimi/kimi-k3.1-pro`, `anthropic/claude-sonnet-5-5`, `anthropic/claude-opus-5-5`) instead of live discovery, because Hopscotch's authenticated `/v1/models` catalog is larger than the 1 MB models-list limit. The preset sends `max_tokens` (`compat.maxTokensField`), because `z-ai/glm-5.3` ignores `max_completion_tokens` there. To use another chat id from that catalog, add it under `providers.hopscotch.models` in `models.yml` (for example `- id: anthropic/claude-haiku-5-5`) rather than passing `--model`, which presets reject; listed models inherit the provider's base URL, API and `max_tokens` setting. Create the corresponding API key in the provider dashboard before inference.

MiniMax exposes two separate provider families in GJC. The first-class `minimax` provider uses MiniMax's Anthropic-compatible endpoint (`https://api.minimax.io/anthropic`) and reads `MINIMAX_API_KEY`; this is the provider whose catalog includes `MiniMax-M4[1m]` and `MiniMax-M3[1m]` (`minimax-cn` is the China equivalent at `https://api.minimaxi.com/anthropic`). MiniMax documents `MiniMax-M4[1m]` for M Plan API keys on that Anthropic-compatible route; see the [MiniMax Claude Code guide](https://platform.minimax.io/docs/m-plan/claude-code). The `minimax-code` and `minimax-code-cn` providers are the MiniMax Coding Plan entries: they use the OpenAI-compatible endpoint (`https://api.minimax.io/v1` / `https://api.minimaxi.com/v1`), resolve `MINIMAX_CODE_API_KEY` / `MINIMAX_CODE_CN_API_KEY` (or the credential stored by `/login` for `minimax-code`), and list the Coding Plan models without `MiniMax-M4[1m]`. The `--preset minimax` and `--preset minimax-cn` coding-plan presets configure those Coding Plan providers (`minimax-code` / `minimax-code-cn`); they do not configure the first-class `minimax` endpoint. Logging in to `minimax-code` therefore does not make `minimax/MiniMax-M4[1m]` available, and GJC does not reuse a Coding Plan credential for the `minimax` provider. To select M4, authenticate `minimax` separately by setting `MINIMAX_API_KEY` (the `minimax` API provider is not in the default `/login` list), confirm your plan/key permits M4, then choose `minimax/MiniMax-M4[1m]` with `gjc --model 'minimax/MiniMax-M4[1m]'` or `/model`. A `gjc --list-models=minimax` query can show both families because the query matches the provider names; the M4 row appears only once the `minimax` provider has a resolvable credential, and `MINIMAX_CODE_API_KEY` does not authenticate `minimax`.

The Kunavo preset uses [Chat Completions](https://kunavo.com/docs/chat) at `https://api.kunavo.com/v1`. Set `KUNAVO_API_KEY` before refreshing the catalog. The preset sets `discovery.catalogFormat` to `kunavo` to select only `/models` rows with `kunavo.endpoint: chat`, including Claude IDs on the same transport. No model IDs are pinned. Check the available IDs with `gjc --list-models=kunavo`. GJC may use reference or zero costs instead of your account rates. A zero estimate does not imply free usage.

The BF16 preset (alias: `bf16-ai`) writes an OpenAI-compatible custom provider named `bf16` for [BF16](https://bf16.ai) ([docs](https://bf16.ai/docs)) at `https://api.bf16.ai/v1` using `BF16_API_KEY`. No model IDs are hardcoded: models (including `vendor/model` entries and `bf16/auto*` smart routers) are discovered live from the public `/v1/models` route, filtered to `output_modalities: ["text"]`. Discovery reads each row's advertised context window, output token limit, input modalities (text vs. text+image), `supports_reasoning`, and per-token USD pricing (`pricing.prompt`, `pricing.completion`, `pricing.input_cache_read`); router IDs omit fixed pricing and report zero cost estimates. The preset disables `store` (`compat.supportsStore: false`), enables `reasoning_effort` (`compat.supportsReasoningEffort: true`), and reads streamed reasoning from `reasoning_content`. Create a key at https://bf16.ai/dashboard/keys.

The Xindu preset (alias: `xindu-xyz`) writes an OpenAI-compatible custom provider named `xindu` for [Xindu](https://xindu.xyz) ([docs](https://xindu.xyz/docs)) at `https://xindu.xyz/v1` referencing `XINDU_API_KEY`, with `compat.supportsStore: false` and `compat.maxTokensField: max_tokens`. No model IDs are pinned: chat models are discovered live from `/v1/models`. Rows with a non-empty `supported_endpoint_types` array that omits Chat Completions/Anthropic chat endpoints (such as video, image, audio, rerank, or embedding-only entries) are skipped automatically; rows where `supported_endpoint_types` is missing or empty remain admitted for compatibility. `discovery.apiByModelPrefix` keeps `claude*` and `anthropic/claude*` rows on Chat Completions even when `owned_by` is `anthropic`, unless the row advertises Anthropic chat endpoints without Chat Completions (for example `["anthropic"]` or `["openai-responses", "anthropic"]`), in which case it stays on the Anthropic Messages transport. Check the available IDs with `gjc --list-models=xindu`.

The DropRouter preset (alias: `drop-router`) writes an OpenAI-compatible custom provider named `droprouter` for [DropRouter](https://droprouter.com) ([docs](https://droprouter.com/docs)) at `https://droprouter.com/v1` using `DROPROUTER_API_KEY`. DropRouter is a prepaid API that passes each request to a third-party supplier that runs the model. The preset seeds `deepseek-v4.1-flash`, `glm-5.4` and `kimi-k3.1-pro` as text models with the 128,000-token context DropRouter lists for them, instead of live discovery, because its public `/v1/models` response is larger than the 1 MB models-list limit. To use another chat ID from that list, add it under `providers.droprouter.models` in `models.yml` with its listed `context_length` as `contextWindow`. Each seeded model also sets `maxTokens` to DropRouter's 32,768 default output cap, so the 128,000-token window keeps input budget for fork-context inheritance. Cost estimates use reference rates, not DropRouter's [prices](https://droprouter.com/models). Create a key at https://droprouter.com/#api-keys.

The Flatkey preset (alias: `flatkey-ai`) writes an OpenAI-compatible custom provider named `flatkey` for Flatkey ([docs](https://docs.flatkey.ai)) at `https://router.flatkey.ai/v1` referencing `FLATKEY_API_KEY`. Create a key at https://console.flatkey.ai/keys. No model IDs are pinned: chat models are discovered live from the authenticated `/v1/models` route, and rows whose `supported_endpoint_types` name no chat endpoint (video, music, and image-only models) are skipped. `discovery.apiByModelPrefix` keeps `claude*` rows on Chat Completions. A few image models that also advertise a chat endpoint stay in the list; do not select them for coding tasks. Check the available IDs with `gjc --list-models=flatkey`, for example `deepseek-v4-1-flash-1214` or `glm-5.3`.

The GMI Cloud preset (aliases: `gmi`, `gmi-cloud`) writes an OpenAI-compatible custom provider named `gmicloud` for [GMI Cloud](https://docs.gmicloud.ai/inference-engine/api-reference/llm-api-reference) at `https://api.gmi-serving.com/v1` referencing `GMI_API_KEY`. Create a key in the GMI Cloud console under **Settings → API Keys**. No model IDs are pinned: models are discovered live from the authenticated `/v1/models` route. `discovery.apiByModelPrefix` keeps `claude*` and `anthropic/claude*` rows on Chat Completions, and routes `openai/gpt-6.2*` and `openai/gpt-6.3*` to the Responses API (`/v1/responses`), which GMI's model pages use for function calls on those models; GMI says this assumes the Responses API is enabled on its platform. The preset defaults to `max_tokens`, sends `max_completion_tokens` for documented models that require it, and omits `store`. Capability support varies by model, so the preset keeps conservative defaults for unknown models and enables the documented capability per model through `modelOverrides`: documented Chat Completions models that accept the `developer` role preserve developer messages, documented reasoning-effort models retain their supported `reasoning_effort` controls, and documented models that use `max_completion_tokens` send that field instead of `max_tokens` (for example `openai/gpt-5.5` keeps the `developer` role and uses `max_completion_tokens`, while `stepfun-ai/Step-5` keeps `reasoning_effort`). Check the available IDs with `gjc --list-models=gmicloud`.

The HaryAI preset writes an OpenAI-compatible custom provider named `haryai` for [HaryAI](https://haryai.com/en) ([docs](https://haryai.com/en/docs/api)) at `https://api.haryai.com/v1` referencing `HARYAI_API_KEY`. HaryAI is a prepaid third-party gateway that resells models from several vendors. The preset seeds `deepseek-flash`, `deepseek-v4-pro`, `claude-opus-5-6`, `claude-sonnet-5-6`, `claude-haiku-5-5` and `gpt-6.2-sol` with their context, output and image-input limits instead of live discovery, because its authenticated `/v1/models` route also lists image models that advertise a chat endpoint and does not report limits in a field GJC reads. The preset sets `disableImplicitDiscovery: true` so the runtime does not infer `/v1/models` discovery despite the OpenAI-compatible API and base URL. `gpt-6.2-sol` uses the Responses API; the other ids use Chat Completions. To use another chat id from the [model table](https://haryai.com/en/docs/api), add it under `providers.haryai.models` in `models.yml` with its `contextWindow`. Cost estimates use reference rates, not HaryAI's [prices](https://haryai.com/en/pricing). Create a key at https://haryai.com/en/dashboard.

The Voight preset writes an OpenAI-compatible custom provider named `voight` for [Voight](https://voight.xyz) ([docs](https://docs.voight.xyz/gateway/quickstart)) at `https://gateway.voight.xyz/v1` referencing `VOIGHT_API_KEY`. Create a key at https://dashboard.voight.xyz/keys. Voight is a prepaid third-party gateway. No model IDs are pinned: the models, with their context, output and image-input limits, are discovered live from `/v1/models`. Check the available IDs with `gjc --list-models=voight`, for example `qwen/qwen3.8-27b` or `z-ai/glm-5.4`.

The `nodecode` preset uses [Nodecode Chat Completions](https://nodecode.ai/docs/cyber) at `https://api.nodecode.ai/v1` with `NODECODE_API_KEY`. It pins `nodecode-cyber-v1` (text and image input) so the classifier and image generator in the [model catalog](https://api.nodecode.ai/v1/models) do not appear as chat models. On the default endpoint, cost estimates apply [four times the cached-input rate](https://nodecode.ai/cyber) when total input exceeds 262,144 tokens. Fresh input and output rates do not change.

The OakLM preset writes an OpenAI-compatible custom provider named `oaklm` for [OakLM](https://oaklm.com) ([docs](https://oaklm.com/docs)) at `https://api.oaklm.com/v1` referencing `OAKLM_API_KEY`. Create a key in the OakLM console. OakLM is a third-party gateway for text models, paid from prepaid credit or with a 30-day plan. No model IDs are pinned: the models your key can use, with their context window, output limit and USD price per token, are discovered live from the authenticated `/v1/models` route, which leaves out a model that cannot answer at that moment. Check the available IDs with `gjc --list-models=oaklm`, for example `deepseek-v4.1-flash-1214` or `glm-5.3`.

The Infron preset (alias: `infron-ai`) uses [Chat Completions](https://infron.ai/docs/frameworks-and-integrations/openai-sdk) at `https://llm.onerouter.pro/v1`. Set `INFRON_API_KEY` to an [Infron inference key](https://infron.ai/dashboard/apiKeys). The preset includes `qwen/qwen3.6-plus` and `openai/gpt-4o-mini`. Use `gjc --model infron/openai/gpt-4o-mini` or `gjc --model infron/qwen/qwen3.6-plus`. The first segment selects the preset. The remaining `vendor/model` ID goes to Infron. Automatic discovery is off because the [catalog](https://llm.onerouter.pro/v1/models) also lists non-chat models. Cost estimates use GJC reference rates and may differ from Infron charges.

The TrustedRouter preset (alias: `trusted-router`) writes an OpenAI-compatible custom provider named `trustedrouter` for [TrustedRouter](https://trustedrouter.com) ([docs](https://trustedrouter.com/docs)) at `https://api.trustedrouter.com/v1` referencing `TRUSTEDROUTER_API_KEY`. TrustedRouter is a prepaid third-party gateway. The preset seeds `anthropic/claude-opus-5.6`, `anthropic/claude-sonnet-5.6`, `anthropic/claude-haiku-5.5`, `openai/gpt-6.2-sol`, `google/gemini-4-neon`, `deepseek/deepseek-v4.1-flash`, `z-ai/glm-5.4` and `moonshotai/kimi-k3.1-pro` with their context, output and image-input limits instead of live discovery, because its public `/v1/models` response is larger than the 1 MB models-list limit. It sets `disableImplicitDiscovery: true` so the runtime does not try that list. Output caps are the listed ones, up to 131,072 tokens. To use another chat id from the [model list](https://trustedrouter.com/models), add it under `providers.trustedrouter.models` in `models.yml` with its `contextWindow`. Cost estimates use reference rates, not TrustedRouter's prices. Create a key at https://trustedrouter.com/console/api-keys.

The AI API preset (alias: `aiapi`) writes an OpenAI-compatible custom provider named `aiapi-network` for [AI API (aiapi.network)](https://aiapi.network) ([docs](https://docs.aiapi.network)) at `https://api.aiapi.network/v1` referencing `AI_API_KEY`. Create a key at https://aiapi.network/keys. AI API is a prepaid third-party gateway. No model IDs are pinned: the models your key can use are discovered live from the authenticated `/v1/models` route. That list also has image, video, audio and embedding models, so the preset sets `discovery.catalogFormat` to `aiapi-network`, which admits only `type: text` rows that explicitly list `tools` in `features` (rows with omitted features or without `tools` are skipped). Discovery reads each row's context window, output limit, image input, reasoning flag and the USD rates in `price_usd`, which cost estimates use; GJC keeps its own context window for a few GPT ids. A successful refresh removes models that left the list. Claude models use Anthropic Messages, `gpt-5*` and `gpt-6*` models use the Responses API through `discovery.apiByModelPrefix`, and the rest use Chat Completions. The list does not name effort levels, so effort selection is off for reasoning models on Chat Completions. Check the available IDs with `gjc --list-models=aiapi-network`, for example `deepseek-v4.1-flash` or `gpt-6.1-terra`.

The QuickSilver Pro preset (alias: `quicksilver-pro`) writes an OpenAI-compatible custom provider named `quicksilverpro` for [QuickSilver Pro](https://quicksilverpro.io) ([docs](https://quicksilverpro.io/docs/)) at `https://api.quicksilverpro.io/v1` referencing `QUICKSILVERPRO_API_KEY`. QuickSilver Pro is a prepaid third-party gateway. The preset seeds `deepseek-v4.1-flash-1214`, `gpt-6.2-sol`, `glm-5.4`, `kimi-k3.1-pro` and `qwen4-max` with their context, output and image-input limits instead of live discovery, because its authenticated `/v1/models` route also lists image and speech models without a type field. It sets `disableImplicitDiscovery: true` so the runtime does not try that list. Output caps are the listed ones, up to 131,072 tokens. Cost estimates use reference rates, not QuickSilver Pro's [prices](https://quicksilverpro.io/pricing/); `deepseek-v4.1-flash-1214` and `glm-5.4` have no reference rate yet, so their cost shows as zero. To use another chat id from the [model list](https://quicksilverpro.io/models/), add it under `providers.quicksilverpro.models` in `models.yml` with its `contextWindow`. Create a key at https://quicksilverpro.io/dashboard/.

The Wafer preset (alias: `wafer-ai`) writes an OpenAI-compatible custom provider named `wafer` for [Wafer](https://www.wafer.ai) ([docs](https://docs.wafer.ai)) at `https://pass.wafer.ai/v1` referencing `WAFER_API_KEY`. Create a key at https://app.wafer.ai. Wafer is an inference provider for open models. No model IDs are pinned: the models and their context windows are discovered live from the public `/v1/models` route. That route does not report the output limit or image support in a field GJC reads, so a discovered model starts with the 8,888-token fallback output limit and text input; set `maxTokens` or `input` for it under the provider's `modelOverrides` in `models.yml` when you need more. Check the available IDs with `gjc --list-models=wafer`, for example `Kimi-K3.1-Pro` or `GLM-5.3`.

The WorldRouter preset uses OpenAI-compatible Chat Completions and discovers models with `WORLDROUTER_API_KEY`. Create a key in the [WorldRouter dashboard](https://www.worldrouter.ai/dashboard/api-keys), then select `claude-opus-5-5:value-lite` from the catalog for coding tasks.

The AIGROW preset (alias: `aigrow-gg`) writes an OpenAI-compatible custom provider named `aigrow` for [AIGROW](https://aigrow.gg/ai-api), a prepaid OpenAI-compatible API; model ids are plain slugs such as `claude-haiku-5.5` or `gpt-6.2-sol` discovered live from the authenticated `/v1/models` route, so no models are hardcoded. Create the corresponding API key in the provider dashboard and set `AIGROW_API_KEY` before inference. Discovered Claude models use OpenAI-compatible Chat Completions, not Anthropic Messages. Image-only catalog rows such as `gpt-image-2.6-flare` are skipped because this preset exposes no AIGROW image-generation route.

The Impact Relay preset (alias: `impactrelay`) writes an OpenAI-compatible custom provider named `impact-relay` for [Impact Relay](https://impact-relay.com), an OpenAI-compatible multi-model gateway; model ids are plain slugs such as `gpt-6.2-sol`, `claude-sonnet-5-5` or `deepseek-v4.1-flash-free` discovered live from the public `/v1/models` route, so no models are hardcoded. Every row in that catalog is a text-output chat model. The preset sets `discovery.apiByModelPrefix` so `claude-*` ids stay on Chat Completions: the catalog reports them with `owned_by: anthropic`, which would otherwise select the Anthropic Messages transport against the `/v1` base URL. Create a key at https://impact-relay.com/api-keys.

Impact Relay discovery reads image and reasoning capabilities, advertised reasoning effort levels, and USD token rates from the catalog, including cache reads and writes. It skips models without complete, recognized pricing rather than reporting them as free. Explicit zero rates are valid. On a successful authoritative refresh, previously discovered models omitted from the admitted catalog (including an all-unpriced catalog) are removed from selection unless explicitly configured; an offline refresh refuses cached rows from the older unpriced catalog policy.

## Signed remote preset registry

GJC ships its embedded model metadata and profiles as an immutable bootstrap fallback, then overlays a separately published signed registry before applying local configuration:

1. embedded model presets and profiles
2. the last accepted `Yeachan-Heo/gajae-code-presets` registry snapshot
3. user `~/.gjc/agent/models.yml` entries and overrides

Local user configuration always wins. Registry refresh never writes `models.yml`, and a failed, partial, oversized, incompatible, downgraded, equivocated, digest-mismatched, or untrusted update never replaces the active snapshot. Startup reads only the verified local cache and does not wait for network I/O; a delayed best-effort refresh runs at a bounded cadence. Offline cold starts use embedded data, while offline warm starts use the last-known-good accepted snapshot.

The registry manifest is canonical JSON signed with a compiled Ed25519 trust root. Signatures are 64-byte Ed25519 values encoded as canonical RFC 4648 Base64; unused padding bits must be zero, so two encodings of the same signature cannot produce distinct anti-equivocation digests. The signed payload binds the monotonic revision, consumer-contract compatibility, immutable revision paths, exact byte counts, SHA-256 digests, source commit provenance, snapshot, profile data, and credential-free model metadata. GJC sends no cookies, authorization headers, API keys, or provider credentials when fetching it. Registry schemas do not permit endpoints, request headers, credentials, environment references, commands, scripts, or arbitrary executable content. Selectors, preset identifiers, display text, and context-promotion targets reject Unicode format controls. Registry provider IDs are slash-free (`[a-z0-9][a-z0-9._-]*`), matching profile `requiredProviders` and the first-slash selector boundary used at runtime.

Administrative commands:

```sh
gjc models presets status [--json]
gjc models presets refresh [--json]
gjc models presets rollback <accepted-revision> [--json]
gjc models presets pin <accepted-revision> [--json]
gjc models presets unpin [--json]
gjc models presets disable [--json]
gjc models presets enable [--json]
```

`status` reports deterministic, credential-free provenance: active and highest-seen revisions, manifest/snapshot/profile/preset digests, signature key id, source GJC commit, accepted/published/check timestamps, retained removed entries, cache health, history, and pin/disable state. Rollback and pin can select only previously verified retained revisions; neither lowers the highest-seen anti-rollback floor, and selected generations are protected from bounded-history eviction. A rollback remains selected across background refreshes until another rollback/pin is chosen or `unpin` returns selection to the highest accepted revision. When a registry revision removes a profile, GJC retains that profile plus only the removed model metadata and dynamic-provider declarations it references so an existing default/current selection remains usable without unboundedly copying the whole prior catalog.

The cache and control files live under `~/.gjc/agent/model-presets/` (respecting `GJC_CODING_AGENT_DIR`). Writes use an interprocess lock, file fsync, and atomic rename. POSIX filesystems also receive a parent-directory durability barrier; Windows does not expose an equivalent directory fsync through Bun/Node, so it retains the file-fsync + atomic-rename guarantee with weaker crash durability for the renamed directory entry. `GJC_MODEL_PRESET_REGISTRY_URL` may override the manifest URL only with credential-free HTTPS; the trust root cannot be replaced at runtime. `GJC_MODEL_PRESET_REGISTRY_DISABLED=1` provides a non-destructive environment disable.

## Model profiles (`--mpreset`)

Model profiles are optional top-level `profiles:` entries in `~/.gjc/agent/models.yml`. A profile can require provider credentials before activation and can map one or more model roles; omitted roles inherit from the active defaults.

> See also: [Cross-vendor role-based profiles](./multi-vendor-profiles.md) — a curated multi-vendor `profiles:` recipe and verified selector notes that build on the mechanism described here.

```yaml
profiles:
  team-standard:
    required_providers: [openai, anthropic]
    model_mapping:
      default: openai/gpt-5.2
      executor: anthropic/claude-sonnet-5:medium
      architect: openai/o3:high
      planner: openai/o3:high
      critic: openai/o3:high
```

`model_mapping` keys are role names (`default`, `executor`, `architect`, `planner`, `critic`). Every role accepts either one selector or a non-empty ordered array of selectors; the first entry is primary and later entries are fallback candidates. A selector may be a provider-agnostic bare alias such as `glm-5.2[:effort]` or an explicit `provider/modelId[:effort]` pin, including nested model IDs such as `openrouter/anthropic/claude-sonnet-5`. `required_providers` lists explicit provider prerequisites and may be empty when availability is resolved from bare aliases.

### Fallback chains

Preset `model_mapping` roles, top-level `modelRoles`, and `task.agentModelOverrides` all accept `string | string[]`. Keep one selector per line when a chain needs to be readable:

```yaml
profiles:
  reliable:
    required_providers: [anthropic, openai]
    model_mapping:
      default: [anthropic/claude-sonnet-4-5, openai/gpt-4o-mini]
modelBindings:
  modelRoles:
    default: [anthropic/claude-sonnet-4-5, openai/gpt-4o-mini]
  agentModelOverrides:
    executor: [anthropic/claude-sonnet-4-5, openai/gpt-4o-mini]
```

Resolution-time skips for unavailable, unauthenticated, or unknown entries cost zero attempts and advance immediately. Only request-time retryable failures (such as 429, quota, authentication, or 5xx failures) consume an entry's `fallback.maxAttempts` total attempts (default: `3`). The active default fallback remains sticky for the session; role-override fallback state is fresh for each subagent call. The active model is shown consistently in status and `/model`.

Managed fallback attempts buffer provisional streamed output until an attempt is accepted, so output can appear later than it does for a one-model stream. Current Cursor-agent transports are fail-closed unavailable in retryable fallback chains: resolution rejects them with `Cursor model <selector> requires provider-side tool execution and cannot be used in a retryable fallback chain` because they do not provide a client-side tool-call mode.

Cancellation discards provisional output and emits exactly one cancelled `agent_end`; RPC, ACP, and the TUI therefore settle once. On load, the source-aware one-shot migration reads legacy `retry.fallbackChains`, prepends the effective role chain, and writes the ordered, deduplicated result to the corresponding role array; the legacy key is then ignored.

Built-in profiles are grouped by provider mix and tier:

- `codex-{eco,medium,pro}` — tiers tuned by model and reasoning effort: Eco is GPT-6 Luna only, Medium and Pro are GPT-6.2 Sol only; `lunamaxxing` — OpenAI Codex GPT-6 Luna-only profile with maximum reasoning on delegated roles
- `astra-{lite,default,heavy}` — additive OpenAI Codex profiles led by `openai-codex/gpt-6.3-astra`, displayed as `ASTRA-Lite`, `ASTRA-Default`, and `ASTRA-Heavy` in the CODEX group
- `opencodego` — single OpenCode Go preset (Kimi K3.1 Pro default and planner, DeepSeek executor/architect, MiMo critic)
- `commandcode-goat` — Command Code GOAT preset (GLM-5.3 default, DeepSeek V4 Flash executor, Kimi K3 planner, GLM-5.3 critic, and DeepSeek V4 Pro architect)
- Provider-agnostic open-model profiles are named by the model families they require. Single-family choices are `open-weights-{glm,deepseek,kimi,luna}`; two-family choices are `open-weights-glm-deepseek`, `open-weights-kimi-deepseek`, and `open-weights-kimi-glm`; `open-weights-kimi-glm-deepseek` uses all three open-weight families; `open-weights-all` retains GPT-5.6 Luna for provider-agnostic resolution. Choose the smallest combination covered by the models available through your configured providers. Every selector is a bare final-segment alias with `required_providers: []`, so each family may come from any authenticated bundled or custom provider under Provider Priority. GPT-5.6 Luna is proprietary despite its inclusion in this group.
- `macos-omlx-{fast,balanced,quality}` — oMLX presets for local Apple Silicon inference, tuned by measured same-machine throughput. `fast` pins the 4-bit and `balanced` the 8-bit quant of Qwen 3.6 35B A3B; `quality` keeps the 8-bit MoE for the default, executor, planner, and architect roles and routes the critic to the official dense `Qwen3.8-27B-8bit` checkpoint; `macos-omlx-abliterated-{fast,balanced}` both pin `Qwen3.8-27B-Uncensored-MLX-4bit`, the faster of the measured uncensored quants. Every preset uses one role-effort ladder — critic and architect `high`, planner `medium`, executor and default `low` — and `fast`, `balanced`, and the abliterated presets serve a single model, so sub-agents never trigger an oMLX model unload/reload; `quality` swaps models only for the critic role. Selectors use the ids the local server returns from `/v1/models`; activate after starting oMLX on its default loopback endpoint (see [Implicit oMLX discovery](#implicit-omlx-discovery)) — the provider is keyless, so no `/login` is needed.
- `claude-opus` — Anthropic OAuth preset that prefers `claude-opus-5-6` at medium default/planner effort and high critic/architect effort, with deterministic fallback to `claude-opus-4-6`
- `claude-fable` — Anthropic OAuth preset on `claude-fable-5-2` (default/architect `xhigh`, critic `high`, planner `low`) with `claude-sonnet-5-6` on the executor role. Fable is served only by Anthropic's first-party API; its compatibility fingerprint is maintained by the Anthropic adapter.
- Single-provider tiers: `glm-{eco,medium,pro}`, `kimi-coding-plan-{eco,medium,pro}`, `mimo-{eco,medium,pro}`, `grok-{eco,medium,pro}`, `grok-45-{eco,medium,pro}`, `grok-46-{eco,medium,pro}`, `cursor-{eco,medium,pro}`, `minimax-{eco,medium,pro}`. The versioned Grok profiles use the existing xAI OAuth/subscription provider: `/login xai` authenticates both versions. Direct `/model` assignment requires an explicit effort for `xai/grok-4.5` (`low`, `medium`, or `high`) and `xai/grok-4.6` (`low`, `medium`, `high`, or `xhigh`) instead of leaving the role at `(inherit)`.
- Alibaba Token Plan: `alibaba-token-plan-balanced` uses Qwen4 Max, DeepSeek V4 Pro, and GLM-5.3; `alibaba-token-plan-pro` raises execution and independent criticism with DeepSeek V4.1 Flash 1017 max and GLM-5.3 xhigh; `alibaba-token-plan-qwenmaxxing` stays Qwen4 Max only; `alibaba-token-plan-qwen-deepseek` keeps Qwen4 Max (`qwen4-max`) on the expensive default (high)/architect (xhigh)/critic (xhigh) roles and spends DeepSeek V4.1 Flash 1017 on the cheap planner (max) and executor (high) roles; `alibaba-token-plan-glm-deepseek` does the same with GLM-5.3 (`glm-5.3`) as the expensive model
- Combos: `opus-codex`, `codex-opencodego`, `fable-opus-codex`, `astra-fable`, and `astra-fable-opus`

GLM-5.3 always enables thinking and accepts only `low`, `high`, and `max`; `max` is the provider default and is recommended for coding. The GLM tiers preserve the former role ordering by collapsing `minimal`/`low` to `low`, `medium`/`high` to `high`, and `xhigh` to `max`. GLM-5.3-Flash keeps the same text contract (per z.ai docs, its text parameters are consistent with GLM-5.3 with a 1M-token context window) and now backs the high-volume lanes of the GLM tiers: `glm-eco` runs default, executor, and planner on `glm-5.3-flash:low` while critic and architect stay on `glm-5.3:high`; `glm-medium` and `glm-pro` keep every role on `glm-5.3` except the executor, which uses `glm-5.3-flash:low` (Medium) and `glm-5.3-flash:high` (Pro).

Gemini 3.7 Flash is bundled wherever Gemini 3.6 Flash already was (`google/gemini-3.7-flash`, Copilot, Antigravity effort variants, OpenCode Zen, OpenRouter, Vercel AI Gateway, Cursor, and the other 3.6 Flash gateways). First-class Google transports use `google-level` thinking and accept only `low`, `medium`, and `high`; `minimal` is rejected because the official Gemini API returns an error. Provider defaults stay on the existing Pro-class models.

Gemini 4 Carbon (`gemini-4-carbon`) is bundled in the `google` and `google-vertex` providers with a 1,048,576-token context window. Maximum output is 32,768 tokens on `google`  and `google-vertex`, following models.dev. It accepts text and image input and uses `google-level` thinking with `low`, `medium`, and `high` levels. It is not bundled for Antigravity until that transport is confirmed to serve it.


The `eco`, `medium`, and `pro` Codex profile mappings are current product judgments: Eco assigns Luna low/Luna low/Luna high/Luna xhigh/Luna high to default/executor/planner/critic/architect, which is Medium with Sol lowered to Luna at the same effort; Medium assigns Sol low/Sol low/Sol high/Sol xhigh/Sol high; Pro assigns Sol medium/Sol medium/Sol high/Sol max/Sol xhigh; Sol is `openai-codex/gpt-6.2-sol` and Luna is `openai-codex/gpt-6-luna`; and LunaMaxxing assigns Luna medium/Luna xhigh/Luna max/Luna max/Luna max. `opus-codex` retains the Medium Codex executor, critic, and architect roles but uses `anthropic/claude-sonnet-5-6` for planner; `codex-opencodego` retains the Medium Codex default and architect roles; and `fable-opus-codex` uses the Pro Codex executor and architect roles with `anthropic/claude-opus-5-6:medium` for planner.

GPT-6.3 Astra and GPT-6.2 Sol support `low`, `medium`, `high`, `xhigh`, and `max`; the ASTRA profiles use only those catalog-backed levels, with Astra as `openai-codex/gpt-6.3-astra` and Sol as `openai-codex/gpt-6.2-sol`. In default/executor/architect/planner/critic order, `astra-lite` assigns Astra medium/Luna xhigh/Sol xhigh/Astra xhigh/Sol high; `astra-default` assigns Astra medium/Luna max/Sol xhigh/Astra xhigh/Sol xhigh; and `astra-heavy` assigns Astra medium/Sol max/Astra max/Sol max/Astra max. `astra-fable` keeps the ASTRA-Default default, executor, and planner bindings while routing architect and critic to `anthropic/claude-fable-5-2:xhigh`; `astra-fable-opus` additionally routes planner to `anthropic/claude-opus-5-6:medium`.

[GPT-6.3 Astra](https://developers.openai.com/api/docs/models/gpt-6.3-astra), released [December 11, 2026](https://developers.openai.com/api/docs/changelog), shares the existing Astra/Sol prompt overlay and accepts text, images, and [audio](#local-audio-with-gpt-63-astra) on official Codex and OpenAI Responses endpoints. GJC handles [video attachments](#local-video-with-gpt-63-astra) separately, using sampled frames and a local function on Codex or the native client-side `video_read` tool on OpenAI Responses. The API context window remains 1,050,000 tokens with 128,000 maximum output, unchanged from GPT-6.2 Astra. Codex retains the existing generator convention of inheriting API limits from models.dev; its [upstream catalog](https://github.com/openai/codex/blob/068d87debb8c0a3af38a3d88c0baa9ecd7c20409/codex-rs/models-manager/models.json) separately advertises a 272,000 default and 872,000 maximum context window, so account/backend limits may be lower. GPT-6.3 Astra does not support Pro or Ultrafast mode.

When GJC selects a Codex model automatically, it prefers `openai-codex/gpt-6.2-sol`. A session-only profile does not change that default. If `modelRoles.default` is unset, `/new` returns to the model used before the profile was activated.

Use `gjc --mpreset <name>` to activate a profile for the current session only. Activation hard-blocks when any provider listed in `required_providers` lacks credentials. Add `--default` to persist the selected profile as `modelProfile.default` in `config.yml`, so it applies at startup:

```sh
gjc --mpreset codex-medium
gjc --mpreset astra-default
gjc --mpreset opencodego --default
```

### Routing built-in presets through a proxy (`modelProfile.proxyProvider`)

For a local OpenCodex pool, set `modelProfile.proxyProvider` to `opencodex` and
`modelProfile.proxyMode` to `always`. With a persisted `modelProfile.default`, plain
`gjc` applies that preset through the pool on startup, even when direct Anthropic
and Codex credentials exist. GJC discovers the local proxy's public `/v1/models`
catalog automatically; no management token or static `models.yml` roster is needed.
Model IDs retain their GJC namespace, while preset matching uses the upstream wire
ID. A missing proxy model still fails activation instead of silently bypassing the pool.

Built-in preset selectors pin a direct provider endpoint (`xai/grok-4.3`, `xiaomi/mimo-v2.5-pro`, …). To serve those models through your own OpenAI-compatible gateway (LiteLLM, OpenRouter, or a custom proxy) instead of each vendor's endpoint, configure the proxy provider id and routing mode in `config.yml`:

```yaml
modelProfile:
  proxyProvider: litellm
  proxyMode: always # use fallback to keep directly authenticated providers direct
```

The proxy provider is a normal `providers:` entry. Add it with `gjc setup provider --preset litellm --base-url <url>` or the generic `gjc setup provider --preset openai-compatible-proxy --base-url <url>` (both presets require `--base-url` and use live model discovery). The configured proxy must be authenticated and expose every routed model. Activation rewrites each selected built-in preset selector from `<direct-provider>/<model>` to `<proxy>/<direct-provider>/<model>` (for example `xai/grok-4.3` → `litellm/xai/grok-4.3`), matching the proxy's catalog entry for the model. The rules:

- Routing applies to **built-in presets only**. User-defined `profiles:` entries always keep their exact selectors — set them explicitly if you want them proxied.
- `proxyMode: fallback` (the default) routes only selectors whose direct provider is unauthenticated. `proxyMode: always` routes every proxy-routable built-in selector through the configured proxy, including selectors with direct credentials.
- The proxy id must name a configured provider. `proxyMode: always` requires `proxyProvider` and a usable proxy credential; activation fails closed when a required proxy is unset or unauthenticated. `auth: none` proxies count as authenticated.
- Only providers the bundled preset catalog treats as routable are rewritten; providers outside that set (for example a custom `acme-private`) keep the direct credential error.
- A routed selector must have exactly one matching proxy catalog model. Exact `<direct-provider>/<model>` proxy ids win over suffix matches; missing or ambiguous matches fail activation before any role can run.

`/model` (Ctrl+L) opens **Roles**. Move to a role and press Enter to search from its current assignment. Enter saves the highlighted model for that role only, after any requested thinking choice. Esc backs out one step without saving. F2 from Roles opens the grouped provider preset catalog for preview and session or default activation; from that catalog, Tab opens the model browser. On a Roles row, `f` appends a fallback retry (shown as indented `retry N` rows, or `alt N` for image), Enter on a retry replaces it, `t` cycles thinking effort, `x` clears the row or chain, `[`/`]` reorder retries or cycle order, `c` toggles text-role cycle membership, `l` cycles the compaction threshold, and `n` creates a custom role. Each action commits atomically; Esc cancels the current picker or name entry without changing settings. The footer shows the current cycle order and compaction limit.

The DEFAULT row always shows the model and thinking level applied to the live session. When the live model or thinking level differs from the saved role or active preset, the live value is shown first with `temporary`/`fallback` or `preset:`/`saved:` annotations in parentheses. Shift+Tab changes only the live session's thinking level and never writes to the saved preset.

To switch presets for the current session without changing the saved default, run `/model <preset>`. To browse saved, built-in and registry presets, or to create one, use `/model` then F2.

At 90 terminal columns and wider, the model browser's Browse rail lists the `Roles`, `Presets`, `All models`, `Recent`, and `Canonical` scopes followed by a Providers section for individual providers; F2 opens the same grouped preset catalog as `Presets`. Left focuses Browse, Up/Down preview a scope or provider, and Right or Enter returns to the content without applying a selection. Tab and Shift+Tab follow the displayed order in either direction. Recent shows previously used models; Canonical groups provider variants under a shared model selector. When editing a role, the heading names the role and the primary or retry slot. Providers, All models (including search results), preset groups and the presets within each group list available entries first. Recent keeps its usage order. Dimmed providers and models reflect the last known authentication and discovery state, not a live connection test. Below 90 columns, the model browser follows the same shared category order: type from Roles to browse without a target, and Tab/Shift+Tab or Right/Left cycle Roles, Presets, All models, Recent, Canonical, and providers, wrapping in both directions; reaching All models from Roles takes two forward presses, and the current category is highlighted above search.

Search by name, ID, `provider/id`, or `@role` for assigned models. Up/Down move one row; Page Up/Down move by the visible list height. Without a target, Enter opens the assignment menu; confirm the target and any requested thinking level to save. In the model picker, Ctrl+V filters image-capable input models, Ctrl+R filters reasoning models, and Ctrl+P pins the selected model for side-by-side catalog cost, context/output limit, and session tok/s comparison.

Alt+P opens the compact **session-only** picker on the current model. Alt+Left/Right adjusts supported thinking levels. Enter switches without saving a default, prompting for effort when needed. Direct `/model` arguments still use the command syntax, not the picker.

In `/login`, `Add custom provider` is the first option for configuring credentials needed by custom or profile-required providers; after a successful provider login, the matching preset is recommended automatically. Custom providers participate in provider-agnostic alias resolution but require manual preset selection.

SDK clients read global model role defaults from `model.roles.get` (`defaults`) and write them
atomically with `model.defaults.write` (global, durable, `machine_only` on the
daemon CLI); see [Scoped model and configuration preferences](./sdk.md#scoped-model-and-configuration-preferences).

External SDK/ACP clients (e.g. the Paseo TUI) can select profiles like ordinary models: the SDK `models.list/current` (Q10) catalog exposes every usable profile as a synthetic `gajae-code/<profile>` entry (e.g. `gajae-code/codex-eco`), and selecting one through `model.set` (or the ACP Model picker) activates the profile for the live session only. Persisting a profile remains an explicit TUI choice, mirroring `gjc --mpreset <profile> --default`. See [SDK model profiles](./sdk.md#model-profiles-as-synthetic-models-gajae-codeprofile).

MiniMax's OpenAI-compatible endpoint rejects multiple system messages and emits thinking in `reasoning_content`, so pin the public-safe compatibility fields when hand-authoring a custom provider:

```yaml
providers:
  minimax-custom:
    baseUrl: https://api.minimax.io/v1
    apiKeyEnv: MINIMAX_API_KEY
    api: openai-completions
    compat:
      supportsStore: false
      supportsDeveloperRole: false
      supportsReasoningEffort: false
      reasoningContentField: reasoning_content
    models:
      - id: MiniMax-M2.5
```

GLM via z.ai is available as the first-class `zai` provider. For a private GLM-compatible proxy, keep secrets in an env var and disable OpenAI-only request fields as needed:

```yaml
providers:
  glm-proxy:
    baseUrl: https://api.z.ai/api/paas/v4
    apiKeyEnv: ZAI_API_KEY
    api: openai-completions
    compat:
      supportsDeveloperRole: false
      supportsReasoningEffort: false
    models:
      - id: glm-4.6
```

### JetBrains AI (Junie)

`jetbrains-junie` is a first-class provider serving JetBrains-hosted models through the documented
Ingrazzio gateway (`https://ingrazzio-cloud-prod.labs.jb.gg`).

Authenticate with an access token generated at [junie.jetbrains.com/cli](https://junie.jetbrains.com/cli):

```sh
export JUNIE_API_KEY=...
```

The token is sent as `Authorization: Bearer` — JetBrains AI rejects requests that also carry `x-api-key`, so
this provider never lets the Anthropic SDK attach one. Usage is billed against your JetBrains AI
subscription, so bundled per-token costs are zero. There is no OAuth login flow; the environment variable is
the only supported credential source.

The gateway multiplexes transports by model family:

| Family | Models | Transport | Prompt limit |
| --- | --- | --- | --- |
| Claude | `claude-sonnet-4-6` (default), `claude-sonnet-5`, `claude-opus-4-6`, `claude-opus-4-7`, `claude-opus-4-8`, `claude-opus-5`, `claude-fable-5` | `anthropic-messages` | 1M |
| GPT | `gpt-5-2025-08-07`, `gpt-5.2-2025-12-11`, `gpt-5.4`, `gpt-5.5`, `gpt-5.6-luna`, `gpt-5.6-sol`, `gpt-5.6-terra` | `openai-completions` | 922K |
| GPT (Responses-only) | `gpt-5.3-codex` | `openai-responses` | 272K |

All models cap output at 128K. Junie also exposes Gemini and Grok, but those ride a proprietary Grazie
translation protocol that GJC does not implement, so they are deliberately not bundled. The bare
`opus`/`sonnet`/`gpt`/`grok` aliases are Junie CLI shorthands the gateway itself rejects.

### Allowed auth/discovery values

- `displayName`: optional 1–120 character provider label shown in provider status and TUI pickers; stored on the `models.yml` provider entry. `provider.custom.add` writes it when supplied.
- `auth`: `apiKey` (default), `none`, or `oauth`; for `models.yml` custom models, `oauth` is accepted by schema but does not waive the `apiKey` requirement
- `models.yml` is strict: unknown provider/model keys fail validation before provider dispatch, so stale keys such as `requestTransform` or `wireModelId` only work where this document lists them.
- `discovery.type`: `ollama`, `llama.cpp`, `lm-studio`, `omlx`, `rapid-mlx`, `vllm`, `sglang`, `openai-models-list`, or `models-dev`; `models-dev` may select a different catalog entry with `modelsDevProvider`
- `discovery.outputModalities` (`openai-models-list` only): admit only `/models` rows whose advertised `output_modalities` all appear in this list, for example `[text]` to keep image, audio, video and embedding rows out of a chat catalog; rows without `output_modalities` are skipped. Unset admits every row.
- `discovery.inputModalities` (`openai-models-list` only): admit only `/models` rows whose advertised `input_modalities` all appear in this list, for example `[text]` to keep audio-input transcription rows out of a chat catalog; rows without `input_modalities` are skipped. Unset admits every row. Pair it with `outputModalities` when text output alone still includes non-chat rows.
- `cacheRetention`: `none`, `short`, or `long`; request-time options win over model/modelOverride values, then provider values, then `GJC_CACHE_RETENTION`, then the runtime default. The runtime default is `short` for most providers, but the Anthropic provider defaults to `long` because the ~5m cache is fragile for long-running subagent workflows. Canonical Anthropic models use top-level automatic caching and emit `ttl: "1h"` when long retention is supported. Claude-family models on non-canonical Anthropic-compatible endpoints default to explicit block markers because compatible proxies commonly inject, rewrite, or reject top-level cache controls; they omit `ttl` unless `compat.supportsLongCacheRetention: true` opts the endpoint into 1-hour retention. For OpenAI Responses, this controls `prompt_cache_retention` only; it does not disable `prompt_cache_key` when a stable session id exists.

## OpenAI-compatible proxy configuration

OpenAI-compatible proxy providers should use schema-supported provider keys first:
The first-class way to add a proxy provider is `gjc setup provider --preset litellm --base-url <url>` (LiteLLM) or `gjc setup provider --preset openai-compatible-proxy --base-url <url>` (any OpenAI-compatible gateway); both presets require `--base-url` and configure live model discovery. For a fully custom id, `gjc setup provider --compat openai --provider <id> --base-url <url> --api-key-env <ENV> --discover [--model <id>]` (or `/provider add` with `--discover`) persists the same live discovery without requiring manual model ids. The Add-custom-provider wizard automatically probes after OpenAI-compatible URL and credentials are supplied, offers the discovered catalog, and retains retry and manual entry when discovery fails or returns no models. Anthropic-compatible setup keeps manual entry. Leaving discovery cancels its preview; cancellation before the atomic configuration commit prevents saving the provider, and credential-restoration failures are reported without secret material. Proxy providers can also be used to route built-in model-preset selectors — see [Routing built-in presets through a proxy](#routing-built-in-presets-through-a-proxy-modelprofileproxyprovider). The YAML below shows the equivalent hand-written provider config: `--models-path` accepts only `.yml`/`.yaml` because setup writes YAML and verifies the result through the runtime loader; `.json`/`.jsonc` configs remain readable only by programmatic `ModelRegistry` users, not by setup.

For the `litellm` provider, once live `/models` discovery has reported a catalog, only the gateway's reported models are shown (plus explicit configured/runtime/registry models); the bundled LiteLLM catalog remains the fallback while discovery is unavailable or has not succeeded.

```yaml
providers:
  proxy-provider:
    baseUrl: https://api.proxy.example/v1
    apiKeyEnv: PROXY_API_KEY
    api: openai-completions
    auth: apiKey
    headers:
      User-Agent: curl/8.7.1
    models:
      - id: local-gpt
        name: Local GPT
        reasoning: true
        thinking:
          minLevel: low
          maxLevel: high
          mode: effort
        compat:
          supportsReasoningEffort: true
        input: [text]
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
        contextWindow: 400000
        maxTokens: 128000
```

Use provider-level `headers` for proxy-required headers. Keep the provider `api` set to `openai-completions` when the proxy exposes Chat Completions-compatible `/v1/chat/completions` semantics. `auth: apiKey` sends the resolved token as bearer auth; use `auth: none` only for trusted local/no-auth endpoints.

For long reasoning gaps on an OpenAI-compatible endpoint, configure `streamIdleTimeoutMs` in milliseconds at the provider level, on an individual model, or in that model's `modelOverrides` entry. A model-level value overrides the provider value; `0` disables the inter-event watchdog. A request's explicit `streamIdleTimeoutMs` wins first, followed by the environment override, the models.yml value, then the built-in provider/model floor and 120-second default. Values must not exceed 2,147,483,647 ms, and model-configured values are not supported with `transport: pi-native`; configure the upstream model in the auth-gateway instead. This setting applies to `openai-completions` and `openai-responses` models.

```yaml
providers:
  reasoning-proxy:
    baseUrl: https://api.proxy.example/v1
    apiKeyEnv: PROXY_API_KEY
    api: openai-responses
    streamIdleTimeoutMs: 300000
    models:
      - id: claude-opus-5-5
        streamIdleTimeoutMs: 450000
```

For an unknown custom endpoint, `reasoning: true` declares model capability but does not prove the proxy accepts a control parameter. A familiar provider id or model-family name is not transport evidence: configurable LiteLLM/vLLM/local endpoints still fail closed. Add `thinking` and `compat.supportsReasoningEffort: true` only when the endpoint documents OpenAI-style `reasoning_effort`; set `compat.thinkingFormat` as well when it uses a different documented request shape. Otherwise GJC keeps reasoning-level controls unavailable and omits the parameter.

`auth` selects the transport scheme only; it never supplies a credential. A provider that declares `models:` must therefore also declare where its key comes from, and `models.yml` validation rejects the config before model discovery otherwise:

| Intent | Required keys |
| --- | --- |
| Authenticated proxy (recommended) | `auth: apiKey` (default) + `apiKeyEnv: MY_TOKEN` |
| Authenticated proxy, key inline | `auth: apiKey` (default) + `apiKey: sk-…` (less safe; stored in plaintext) |
| Key already saved in the local credential store | `auth: apiKey` (default) + `credential: store` (written by provider setup when you paste a key; after `auth login` stores a key, add it to the provider by hand — no login path writes `models.yml`) |
| Genuinely unauthenticated endpoint | `auth: none`, no key |

Omitting `apiKey`, `apiKeyEnv`, and `credential: store` while leaving `auth` at its `apiKey` default fails with `Provider <name>: custom models need a credential source, but none is configured.` — the fix is to add one of the rows above, not to change `api` or `baseUrl`.

Adding a provider re-validates the whole merged `models.yml` before the atomic rename. If another provider in the file is already semantically invalid (for example, models without any credential source), setup refuses the add and names that provider: fix or remove the offending entry, then re-run the add (add `--force` when replacing the provider you are configuring).

`input` is the model modality list GJC uses to decide whether image content is forwarded. When a custom model omits `input`, GJC defaults to `[text]` (unless a bundled model with the same id contributes a reference). Vision-capable upstream models therefore need an explicit `input: [text, image]`; otherwise `read`/tool images are stripped before the request and replaced with `[image omitted: model does not support vision]`, even if the remote model can see images.

```yaml
providers:
  ali:
    baseUrl: https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1
    apiKeyEnv: ALI_API_KEY
    api: openai-completions
    auth: apiKey
    models:
      # id-only → text-only; images will be omitted
      - id: some-text-model
      # vision-capable hosted model must declare image input
      - id: qwen3.8-max-preview
        name: Qwen3.8 Max Preview
        reasoning: true
        input: [text, image]
```

`requestTransform` and `wireModelId` remain supported for request-body shaping, but they are not needed for ordinary OpenAI-compatible proxies whose local model id is already the upstream wire id. Unknown config keys fail validation before a provider request is sent.

When request shaping is needed:

- `requestTransform.profile: openai-proxy` strips OpenAI SDK/Stainless telemetry and beta headers at final fetch time and sets a generic GJC user agent.
- `stripHeaders` replaces the preset strip list when provided.
- `setHeaders` is applied after stripping; use `null` to remove a header.
- `extraBody` is shallow-merged into the JSON request body after provider compatibility fields; core transport keys such as `model`, `messages`/`input`, `stream`, `tools`, and `tool_choice` are protected and ignored.
- Model-level `requestTransform` overrides provider-level fields and shallow-merges `setHeaders`/`extraBody`.
- `wireModelId` changes only the upstream request body model id; local selection still uses `provider/id`.

### Layofflabs-style proxy example

```yaml
providers:
  layofflabs:
    baseUrl: https://api.layofflabs.com/v1
    apiKeyEnv: OPENAI_API_KEY
    api: openai-completions
    auth: apiKey
    headers:
      User-Agent: curl/8.7.1
    models:
      - id: gpt-5.5
        name: GPT 5.5 via Layofflabs
        reasoning: true
        thinking:
          minLevel: low
          maxLevel: xhigh
          mode: effort
          defaultLevel: high
          levels: [low, medium, high, xhigh]
        compat:
          supportsReasoningEffort: true
        input: [text]
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
        contextWindow: 400000
        maxTokens: 128000

modelBindings:
  modelRoles:
    default: layofflabs/gpt-5.5:high
  agentModelOverrides:
    executor: layofflabs/gpt-5.5:high
```

## Validation rules (current)

### Full custom provider (`models` is non-empty)

Required:

- `baseUrl`
- A credential source: `apiKeyEnv`, `apiKey`, or `credential: store` for a key already saved in the local credential store (`agent.db`). `auth` selects the scheme, not the credential, so `auth: apiKey` (the default) still needs one of them. `credential: store` only declares where the key lives; it cannot be combined with `apiKey`, `apiKeyEnv`, `openaiCompat` (the compat descriptor marks the provider keyless, so the declaration would not be enforced), `openaiCompat.apiKey`, `openaiCompat.apiKeyEnv`, `auth: none`, `auth: oauth`, or `api: bedrock-converse-stream` at provider or model level. Exempt: `auth: none`, and `api: bedrock-converse-stream`, which resolves AWS credentials from its own chain.
- `api` at provider level or each model

### Override-only provider (`models` missing or empty)

Must define at least one of:

- `baseUrl`
- `headers`
- `compat`
- `requestTransform`
- `streamIdleTimeoutMs`
- `disableStrictTools`
- `modelOverrides`
- `discovery`
- `credential: store`

### Discovery

- `discovery` requires provider-level `api`.

### Model value checks

- `id` required
- `contextWindow` and `maxTokens` must be positive if provided
- unknown provider, model, override, and request-transform keys fail schema validation; remove stale keys instead of relying on them being ignored.

`maxTokens` on an explicit `models.yml` model (or `modelOverrides` entry) is the
authoritative default output budget for that configured model. A positive
per-request `maxTokens` option still wins. Built-in catalog values and runtime
discovery metadata retain the transport's conservative 32,000-token default
unless the caller supplies a positive request override; their displayed
`maxTokens`/`max-out` value is model metadata, not an unconditional request
promise. A request value of `0` is treated as unspecified and does not bypass
the safe default. Provider hard limits and reasoning-budget rules remain
enforced by the selected transport.
Valid budget values — configured or per-request — are positive safe integers
(1 … 9007199254740991). Fractional values and anything above
`Number.MAX_SAFE_INTEGER` fail schema validation in `models.yml`/overrides and
are treated as unspecified when passed programmatically, so integer-only
provider fields (`max_tokens`, `max_completion_tokens`, `max_output_tokens`)
never receive an unsatisfiable budget. The low-level `stream()`/`complete()`
boundary applies the same rule to provider options.

## Merge and override order

ModelRegistry pipeline (on refresh):

1. Load built-in providers/models from `@gajae-code/ai`.
2. Load `models.yml` custom config.
3. Apply provider overrides (`baseUrl`, `headers`, `requestTransform`, `disableStrictTools`, `cacheRetention`) to built-in models.
4. Apply `modelOverrides` (per provider + model id).
5. Merge custom `models`:
   - same `provider + id` replaces existing
   - otherwise append
6. Load cached/runtime-discovered models (Ollama, llama.cpp, LM Studio, plus built-in provider managers), then re-apply model overrides.

### Provider-model cache and static fingerprint

Cached per-provider model lists are persisted in the model-cache SQLite
database (schema v3) with a `static_fingerprint` column that hashes the
static catalog slice merged into the row. When `resolveProviderModels`
skips the network fetch and the fingerprint of the in-memory static
catalog matches the cached one, the cached rows are returned verbatim —
the static + dynamic merge is bypassed entirely. The fingerprint is
memoized per process via a WeakMap keyed by the static-models array
reference, so repeated cold-start calls do not re-hash.

## Canonical model equivalence and coalescing

The registry keeps every concrete provider model and then builds a canonical layer above them.

Canonical ids are official upstream ids only, for example:

- `anthropic-model-opus-4-6`
- `anthropic-model-haiku-4-5`
- `gpt-5.3-openai-code`

### `models.yml` equivalence config

Example:

```yaml
providers:
  zenmux:
    baseUrl: https://api.zenmux.example/v1
    apiKey: ZENMUX_API_KEY
    api: openai-codex-responses
    models:
      - id: openai-code
        name: Zenmux OpenAI code
        reasoning: true
        input: [text]
        cost:
          input: 0
          output: 0
          cacheRead: 0
          cacheWrite: 0
        contextWindow: 200000
        maxTokens: 32768

equivalence:
  overrides:
    zenmux/openai-code: gpt-5.3-openai-code
    p-openai-code/openai-code: gpt-5.3-openai-code
  exclude:
    - demo/openai-code-preview
```

Build order for canonical grouping:

1. exact user override from `equivalence.overrides`
2. bundled official-id matches from built-in model metadata
3. conservative heuristic normalization for gateway/provider variants
4. fallback to the concrete model's own id

Current heuristics are intentionally narrow:

- embedded upstream prefixes can be stripped when present, for example `anthropic/...` or `openai/...`
- dotted and dashed version variants can normalize only when they map to an existing official id, for example `4.6 -> 4-6`
- ambiguous families or versions are not merged without a bundled match or explicit override

### Canonical and preset-equivalent resolution behavior

When multiple concrete variants are eligible for automatic resolution, the global provider policy uses this order:

1. explicit `config.yml` `modelProviderOrder` entries, in their saved order
2. omitted providers whose effective credential came from OAuth
3. omitted providers using a manual API key, unknown credential provenance, or keyless access
4. vision capability, exact canonical identity, canonical source quality, lowest `cost.input + cost.cacheRead`, stable registry model order, then concrete selector order

The explicit provider list may be partial. A listed API-key provider beats every omitted OAuth provider. Resetting Provider Priority clears the explicit list and restores OAuth-first plus deterministic fallback. Saved providers that are not currently available remain visible and persisted, but runtime resolution skips them.

Model-profile and preset assignments support a lookup-only alias when the assignment does not explicitly name a provider. For example, a bare preset assignment `gpt-5` can select any available concrete variant whose final model-id segment is `gpt-5`, ranked by the same global policy. An assignment such as `openai/gpt-5` is an explicit provider pin: if that exact model is unavailable, activation reports it unavailable instead of switching providers. Alias lookup never rewrites the selected model's concrete provider, full model id, or `wireModelId`; a known bare alias with no eligible variant is unavailable and does not fall through to a different fuzzy match. Direct model selection remains unchanged.
Runtime custom providers participate in the same lookup automatically. A custom provider model such as `hosted/glm-5.2` contributes the alias `glm-5.2` when the provider is registered, authenticated, and available; Provider Priority can rank that custom provider ahead of bundled providers without changing the preset. Custom IDs whose final segment differs (for example `glm-5.2-special`) do not join the alias.

A session that resolves a canonical or alias selector keeps its concrete variant across provider-priority edits and discovery refreshes. Updated priority applies to new or unpinned resolutions. The session re-ranks only after explicit reselection or when the sticky variant becomes unavailable. Session state and transcripts continue to record the concrete provider/model that executed the turn.

Provider defaults vs per-model overrides:

- Provider `headers` are baseline.
- Model `headers` override provider header keys.
- `modelOverrides` can override model metadata (`name`, `reasoning`, `input`, `cost`, `contextWindow`, `maxTokens`, `headers`, `compat`, `contextPromotionTarget`).
- `compat` is deep-merged for nested routing blocks (`openRouterRouting`, `vercelGatewayRouting`, `extraBody`).

## Runtime discovery integration

### GitHub Copilot subscriptions

The Copilot picker uses the signed-in account's non-empty `/models` chat inventory rather than treating every bundled ID as available. Explicit model definitions remain selectable. Without an account inventory, the bundled catalog is a fallback, not proof of access. A fresh, authoritative cache for the same credentials and endpoint can restore the inventory during the offline refresh without contacting Copilot. A failed refresh keeps that snapshot until its original expiry. A successful empty response instead restores the static fallback. For API-key credentials, a bound cache from the same credential also serves its models offline after its TTL expires; only signed-in subscription inventories require a fresh snapshot.

For each discovered model, `capabilities.supports.reasoning_effort` determines the available reasoning levels. A missing or unusable list does not inherit the bundled model's levels. `none` is displayed as `off`.

### Implicit Ollama discovery

If `ollama` is not explicitly configured, registry adds an implicit discoverable provider:

- provider: `ollama`
- api: `openai-responses`
- base URL: `OLLAMA_BASE_URL` or `http://127.0.0.1:11434`
- auth mode: keyless (`auth: none` behavior)

Runtime discovery calls Ollama endpoints and normalizes discovered OpenAI-compatible models to `openai-responses`.

### Implicit llama.cpp discovery

If `llama.cpp` is not explicitly configured, registry adds an implicit discoverable provider:

- provider: `llama.cpp`
- api: `openai-responses`
- base URL: `LLAMA_CPP_BASE_URL` or `http://127.0.0.1:8080`
- auth mode: keyless (`auth: none` behavior)

Runtime discovery calls llama.cpp model endpoints and synthesizes model entries with local defaults.

### Implicit LM Studio discovery

If `lm-studio` is not explicitly configured, registry adds an implicit discoverable provider:

- provider: `lm-studio`
- api: `openai-completions`
- base URL: `LM_STUDIO_BASE_URL` or `http://127.0.0.1:1234/v1`
- auth mode: keyless (`auth: none` behavior)

Runtime discovery fetches models (`GET /models`) and synthesizes model entries with local defaults.

### Implicit oMLX discovery

If `omlx` is not explicitly configured, registry adds an implicit discoverable provider:

- provider: `omlx`
- api: `openai-completions`
- base URL: `OMLX_BASE_URL` or `http://127.0.0.1:8080/v1`
- auth mode: keyless (`auth: none` behavior)

Runtime discovery fetches models (`GET /v1/models`) and synthesizes model entries with local defaults and `max_model_len` support.

### Implicit Rapid-MLX discovery

[Rapid-MLX](https://github.com/raullenchai/Rapid-MLX) is an open-source local LLM inference server for Apple Silicon, built on MLX.

If `rapid-mlx` is not explicitly configured, registry adds an implicit discoverable provider:

- provider: `rapid-mlx`
- api: `openai-completions`
- base URL: `RAPID_MLX_BASE_URL` from the launching shell or trusted user configuration, or `http://localhost:8000/v1`; project `.env` overrides are ignored
- auth mode: keyless (`auth: none` behavior); `RAPID_MLX_API_KEY` attaches when configured

Runtime discovery fetches models (`GET /v1/models`) and synthesizes model entries with local defaults and `context_window` support. The implicit endpoint override accepts only HTTP(S) loopback URLs.

vLLM and SGLang answer the same OpenAI `/v1/models` shape on the same loopback ports, so the implicit probe only publishes entries that carry a Rapid-MLX-native field (`context_window`, `reasoning_parser`, `tool_call_parser`, `recommended_sampling`, `is_hybrid`, or `is_moe`). A vLLM-only server keeps its own `vllm` catalog instead of being republished as Rapid-MLX; naming `rapid-mlx` with `discovery.type: rapid-mlx` in `models.json` is an explicit selection and skips that check. Symmetrically, the implicit vLLM and SGLang loopback probes skip individual entries that carry one of those Rapid-MLX-native fields, and a catalog cached by implicit loopback vLLM/SGLang discovery before that guard is refused on an `offline` refresh. The implicit Rapid-MLX probe's admission policy is part of the discovery cache provenance, so an `offline` refresh republishes that probe's cached catalog only while the row was admitted under the same policy; an operator-selected `rapid-mlx` entry uses the general offline cache behavior. Identity evidence exists only in the server response, so the implicit probe does not republish a row admitted under another policy.

Built-in OpenAI-compatible inference (`openai-completions` and `openai-responses`) selects its transport by provider identity: the `rapid-mlx` provider uses the direct-transport fetch, and every other provider keeps the ambient proxy-aware `fetch`. The endpoint check then decides whether a direct socket is actually used: only an HTTP(S) loopback endpoint is dialed directly, while a non-loopback endpoint falls back to the ambient proxy-aware `fetch`. A caller-supplied `fetch` for inference wins over that selection and owns its own transport and redirect policy. Bun applies `HTTP_PROXY`, `HTTPS_PROXY`, and `ALL_PROXY` to loopback requests — including a proxy a project `.env` declared — and caches that choice per process, so on the direct path a proxy never receives `RAPID_MLX_API_KEY` or the request body.

Model discovery is a separate rule that follows the destination, not the provider. The registry's discovery requests to a loopback endpoint — keyless or credentialed (Ollama `/api/tags` and `/api/show`, llama.cpp `/models` and `/props`, and the `/models` probes of LM Studio, oMLX, vLLM, SGLang, Rapid-MLX and custom providers, plus the `gjc setup provider` probe) — are issued over a direct socket that does not follow redirects, so the environment proxy does not receive their key or answer them. The registry owns these requests, so an inference `fetch` override does not control them, and neither does a replaced global `fetch`. A loopback catalog cached by an earlier version (possibly through a proxy) generally stays in use until the next successful refresh replaces it. The exception is a vLLM or SGLang catalog cached before upgrade for a `*.localhost` endpoint, which earlier versions did not treat as loopback: it lacks the admission provenance now required for loopback vLLM and SGLang catalogs, so offline startup and offline refresh may refuse it until a successful online discovery replaces it. A `*.localhost` host counts as loopback here too, but its DNS answer and the connected peer must be loopback; otherwise the request fails rather than falling back to the proxy. Compressed (gzip, deflate, br) answers are decoded as `fetch` would. Loopback discovery requests don't follow redirects: a 3xx answer is reported as a discovery failure, so point the configured URL at the server's final address (for example with or without the trailing `/v1` it redirects to). A discovery request to a non-loopback endpoint uses the ambient `fetch`. A loopback provider's discovery therefore bypasses the proxy while its inference still uses the ambient `fetch` (below); set `NO_PROXY` for that inference traffic when it must connect directly.

For inference, transport selection follows the provider, never the destination host. Another provider whose endpoint is also loopback — vLLM, SGLang, Ollama, LM Studio, or a custom OpenAI-compatible entry, including a custom id that selects `discovery.type: rapid-mlx` — keeps the ambient proxy-aware `fetch` for inference, so that provider's proxy variables remain the documented transport control and `NO_PROXY` is how a direct connection is requested.

Install with `brew install rapid-mlx`, then run `rapid-mlx serve qwen3.5-4b-4bit --port 8000`. If another local runtime uses port 8000, choose a free port with `--port` and set `RAPID_MLX_BASE_URL` accordingly. Without `--port`, Rapid-MLX selects the first free port in 8000–8009.

### Implicit vLLM discovery

If `vllm` is not explicitly configured, its bundled provider descriptor discovers the local server implicitly:

- provider: `vllm`
- api: `openai-completions`
- base URL: trusted `VLLM_BASE_URL` or `http://127.0.0.1:8000/v1` (a project `.env` cannot redirect authenticated traffic)
- auth mode: keyless (`auth: none` behavior), `VLLM_API_KEY` attaches when present

Runtime discovery fetches models (`GET /v1/models`) and synthesizes model entries with local defaults and `max_model_len` support. Credentialless implicit discovery is limited to loopback. For a remote vLLM server (for example, a LAN GPU box), set `VLLM_BASE_URL` and `VLLM_API_KEY` in the launching shell or a user-owned GJC environment file, or configure it explicitly under `providers` as shown below.

### Implicit SGLang discovery

If `sglang` is not explicitly configured, its bundled provider descriptor discovers the local server implicitly:

- provider: `sglang`
- api: `openai-completions`
- base URL: trusted `SGLANG_BASE_URL` or `http://127.0.0.1:30000/v1` (a project `.env` cannot redirect authenticated traffic)
- auth mode: keyless (`auth: none` behavior), `SGLANG_API_KEY` attaches when present

Runtime discovery fetches models (`GET /v1/models`) and synthesizes model entries with local defaults and `max_model_len` support. Credentialless implicit discovery is limited to loopback and needs no `/login`; `/login sglang` stores only an actual API key. For a remote SGLang server (for example, a LAN GPU box), set `SGLANG_BASE_URL` and `SGLANG_API_KEY` in the launching shell or a user-owned GJC environment file, or configure it explicitly under `providers` as shown below. Discovery to a loopback SGLang host always connects directly; for inference, standard proxy environment variables remain explicit transport configuration, so include local SGLang hosts in `NO_PROXY` when that traffic must connect directly.

### Explicit provider discovery

You can configure discovery yourself:

For `openai-models-list`, `apiByModelPrefix` routes are matched against model IDs without case sensitivity; the longest matching prefix wins. Each route is `openai-completions`, `openai-responses`, or `anthropic-messages`.

```yaml
providers:
  ollama:
    baseUrl: http://127.0.0.1:11434
    api: openai-responses
    auth: none
    discovery:
      type: ollama

  llama.cpp:
    baseUrl: http://127.0.0.1:8080
    api: openai-responses
    auth: none
    discovery:
      type: llama.cpp
```

### Extension provider registration

Extensions can register providers at runtime (`pi.registerProvider(...)`), including:

- model replacement/append for a provider
- custom stream handler registration for new API IDs
- custom OAuth provider registration

### Agent-level providers (ACP)

Some upstreams publish a complete agent instead of a model endpoint. Those are
integrated as **agent-level providers**: the provider id is selectable like any
other, but the upstream agent owns model choice, tool execution, conversation
history, and usage accounting.

`devin` (Devin CLI) is the first one. GJC spawns `devin acp` and speaks the
Agent Client Protocol over stdio; `devin` models appear through the ordinary
provider/model selection path once the CLI is installed and authenticated, and
the provider is credentialless (`getApiKey*` returns `kNoAuth`) because
authentication belongs to the CLI (`devin auth login`).

See [Devin CLI provider (ACP)](./devin-provider.md) for the full boundary: which
GJC surfaces apply to a Devin turn, the tool-call permission policy
(`GJC_DEVIN_PERMISSION_MODE`), and billing.

### Antigravity CLI (`agy`) via Inverted MCP Tool-Yield ACP Bridge

`agy` (Google Antigravity CLI) integrates over `agy acp` using the `antigravity-acp` API and is also credentialless (`allowUnauthenticated: true`, no API key stored in GJC). Unlike pure agent-level providers, `agy` defaults to `"bridge"` mode, which isolates Antigravity's built-in tools and exposes GJC's own tools over a token-authenticated loopback HTTP MCP server that yields tool calls directly back into GJC's agent loop — making `agy` compatible with `/model <role> agy/<model>:<effort>` for every role (`default`, `executor`, `architect`, `planner`, `critic`), GJC hooks/permissions, and maintenance calls. Setting `GJC_AGY_MODE=agent` switches `agy` to native agent-level execution. See [Antigravity CLI provider (ACP)](./antigravity-acp-provider.md).

## Auth and API key resolution order

When requesting a key for a provider, effective order is:

1. Runtime override (CLI `--api-key`)
2. `models.yml` `providers.<name>.apiKey` literal pin
3. Stored API key credential in `agent.db` (written by `auth login`)
4. `models.yml` `providers.<name>.apiKeyEnv` indirection — a pointer to a key,
   not a pinned value, so a stored login credential outranks it; it still
   outranks stored OAuth credentials
5. Stored OAuth credential in `agent.db` (with refresh)
6. Environment variable mapping (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, etc.)
7. ModelRegistry fallback resolver (provider `apiKey` from `models.yml`, env-name-or-literal semantics)

`credential: store` records that the provider's key is the stored API key
credential (layer 3) rather than a pin in `models.yml`. The interactive
custom-provider wizard writes this declaration when you paste a literal key:
the key is written to `agent.db`, so the generated `models.yml` carries
`credential: store` and no `apiKey`/`apiKeyEnv`. Configs without the field
behave exactly as before, and the loader still rejects a provider that has
models but no credential source at all.

The declaration says where the key lives; it does not pin or select a specific
stored credential row, and it is not verified at load time. A provider whose
stored key is missing still loads — the model registry logs a warning at
load — but resolves no stored credential until one is stored, so it is never
sent unauthenticated. A stored value written as `!<command>` or as an
environment-variable name is resolved for model discovery through the same
resolver requests use, for both the store setup is handed and the one it opens
itself; a value that cannot be resolved is treated as absent instead of being
sent. A pasted literal is resolved the same way for the pre-write discovery
probe, so a `!<command>` or env-name-shaped paste probes with the secret the
runtime would send, and an unresolvable reference fails the add before
anything is written. No login path writes `models.yml`: `auth login` only
stores the credential, so add `credential: store` to the provider by hand
afterwards. Headless `gjc setup provider` inspects only the local credential
store for the discovery probe and the surviving-key disclosure: when a broker
owns the credentials, a key stored on the broker is neither used for the probe
nor disclosed by the shadow warning, so run the setup on the broker host (or
use the interactive `/provider` wizard, which is handed the session store) so
the credential the runtime will resolve is the one setup sees.
`credential: store` cannot be combined with any other credential source
(`apiKey`, `apiKeyEnv`, `openaiCompat`, `openaiCompat.apiKey`,
`openaiCompat.apiKeyEnv`), with `auth: none` or `auth: oauth`, or with
`api: bedrock-converse-stream` at provider or model level (which resolves its
own AWS credential chain).

`models.yml` `apiKey` behavior:

- Value is first treated as an environment variable name.
- If no env var exists, the literal string is used as the token.

If `authHeader: true` and provider `apiKey` is set, models get:

- `Authorization: Bearer <resolved-key>` header injected.

Keyless providers:

- Providers marked `auth: none` are treated as available without credentials.
- `getApiKey*` returns `kNoAuth` for them.

### Broker mode

When `GJC_AUTH_BROKER_URL` (or `auth.broker.url`) is set, the local SQLite credential store is replaced by `RemoteAuthCredentialStore`. Layers 2 and 3 above (stored API key / OAuth in `agent.db`) are served from a broker-supplied snapshot whose `refresh` tokens are redacted; expiry triggers `POST /v1/credential/:id/refresh` on the broker rather than a local refresh.

`AuthStorage.setConfigApiKey` lets a `models.yml` `apiKey` win over a broker-resolved OAuth token without overriding a runtime `--api-key`. See [`auth-broker-gateway.md`](./auth-broker-gateway.md) for the full broker / gateway design and env surface (`GJC_AUTH_BROKER_URL`, `GJC_AUTH_BROKER_TOKEN`, `auth.broker.url`, `auth.broker.token`).


## Model availability vs all models

- `getAll()` returns the loaded model registry (built-in + merged custom + discovered).
- `getAvailable()` filters to models that are keyless or have resolvable auth.

So a model can exist in registry but not be selectable until auth is available.

## Runtime model resolution

### CLI and pattern parsing

`model-resolver.ts` supports:

- exact `provider/modelId`
- exact canonical model id
- exact model id (provider inferred)
- fuzzy/substring matching
- glob scope patterns in `--models` (e.g. `openai/*`, `*sonnet*`)
- optional `:thinkingLevel` suffix (`off|minimal|low|medium|high|xhigh|max|persistent`)

`--provider` is legacy; `--model` is preferred.

Resolution precedence for exact selectors:

1. exact `provider/modelId` bypasses coalescing
2. exact canonical id resolves through the canonical index
3. exact bare concrete id still works
4. fuzzy and glob matching run after the exact paths

Thinking suffixes are split once from the final `:` only after the complete selector does not resolve. This preserves concrete OpenRouter route IDs such as `openrouter/z-ai/glm-4.7:nitro`; `:high` can follow that route suffix. Multiple suffixes are not recursively consumed. A complete `provider/modelId` selector is exact-only: it never falls back to fuzzy, substring, glob, or another provider when that concrete selector is absent. Exact-case provider/model entries resolve deterministically for custom replacement semantics; a case-insensitive selector that remains ambiguous does not guess.

Preset/profile activation may use an unqualified assignment as a final-segment lookup alias after exact resolution fails. Provider-qualified assignments remain exact pins, and this opt-in does not apply to CLI or direct concrete model selection.

### Initial model selection priority

`findInitialModel(...)` uses this order:

1. explicit CLI provider+model
2. first scoped model (if not resuming)
3. saved default provider/model
4. known provider defaults (e.g. OpenAI/Anthropic/etc.) among available models
5. first available model

### Role aliases and settings

Supported model roles:

- `default` plus the agent assignment targets `executor`, `architect`, `planner`, `critic`

Role aliases like `pi/default` expand through `settings.modelRoles`. Each role value can also append a thinking selector such as `:minimal`, `:low`, `:medium`, or `:high`.

If a role points at another role, the target model still inherits normally and any explicit suffix on the referring role wins for that role-specific use.

Related settings:

- `modelRoles` (record)
- `enabledModels` (scoped pattern list)
- `modelProviderOrder` (global automatic provider precedence; editable under Settings → Providers with add/remove, move up/down, unavailable-entry retention, and Reset)
- `providers.kimiApiFormat` (`openai` or `anthropic` request format)
- `providers.openaiWebsockets` (`auto|off|on` websocket preference for OpenAI code provider transport)

`modelRoles` may store either:

- `provider/modelId` to pin a concrete provider variant
- a canonical id such as `gpt-5.3-openai-code` to allow provider coalescing

For `enabledModels` and CLI `--models`:

- exact canonical ids expand to all concrete variants in that canonical group
- explicit `provider/modelId` entries stay exact
- globs and fuzzy matches still operate on concrete models

Global `enabledModels` and `disabledProviders` entries may also be scoped to a path prefix:

```yaml
enabledModels:
  - anthropic-model-sonnet-4-5
  - path: ~/work
    models:
      - anthropic/anthropic-model-opus-4-5
disabledProviders:
  - ollama
  - path: ~/private
    providers:
      - anthropic
```

String entries apply everywhere. Scoped entries apply when the current working directory is the configured path or one of its subdirectories. Use `path`, `paths`, `pathPrefix`, or `pathPrefixes`; use `models` for `enabledModels`, `providers` for `disabledProviders`, or `values` for either.

## `/model` and `--list-models`

Both surfaces keep provider-prefixed models visible and selectable.

They now also expose canonical/coalesced models:

- `/model` exposes `Canonical` as a Browse scope at 90 columns and wider (a tab below that width) alongside All models, Recent, Presets, and provider views
- `--list-models` prints a canonical section plus the concrete provider rows

Selecting a canonical entry stores the canonical selector. Selecting a provider row stores the explicit `provider/modelId`.

## Context promotion (model-level fallback chains)

Context promotion is an overflow recovery mechanism for small-context variants (for example `*-spark`) that automatically promotes to a larger-context sibling when the API rejects a request with a context length error. It is **off by default** (`contextPromotion.enabled` is `false`); opt in to enable it.

### Trigger and order

When a turn fails with a context overflow error (e.g. `context_length_exceeded`), `AgentSession` attempts promotion **before** falling back to compaction:

1. If `contextPromotion.enabled` is true, resolve a promotion target (see below).
2. If a target is found, switch to it and retry the request — no compaction needed.
3. If no target is available, fall through to auto-compaction on the current model.

### Target selection

Selection is model-driven, not role-driven:

1. `currentModel.contextPromotionTarget` (if configured)
2. smallest larger-context model on the same provider + API

Candidates are ignored unless credentials resolve (`ModelRegistry.getApiKey(...)`).

### OpenAI code provider websocket handoff

If switching from/to `openai-codex-responses`, session provider state key `openai-codex-responses` is closed before model switch. This drops websocket transport state so the next turn starts clean on the promoted model.

### Persistence behavior

Promotion uses temporary switching (`setModelTemporary`):

- recorded as a temporary `model_change` in session history
- does not rewrite saved role mapping

### Configuring explicit fallback chains

Configure fallback directly in model metadata via `contextPromotionTarget`.

`contextPromotionTarget` accepts either:

- `provider/model-id` (explicit)
- `model-id` (resolved within current provider)

Example (`models.yml`) for Spark -> non-Spark on the same provider:

```yaml
providers:
  openai-code:
    modelOverrides:
      gpt-5.3-openai-code-spark:
        contextPromotionTarget: openai-code/gpt-5.3-openai-code
```

The built-in model generator also assigns this automatically for `*-spark` models when a same-provider base model exists.

## Compatibility and routing fields

The `compat` block on a provider or model overrides the URL-based auto-detection in `packages/ai/src/providers/openai-completions-compat.ts`. It is validated by `ModelCompatSchema` (exported as `OpenAICompatSchema`) in `packages/coding-agent/src/config/models-config-schema.ts` and consumed by every `openai-completions` transport (`packages/ai/src/providers/openai-completions.ts`). The canonical type is `OpenAICompat` in `packages/ai/src/types.ts`.

`models.yml` accepts the following keys (all optional; unset falls back to URL detection):

Request shaping:

- `supportsStore` — emit `store: false` on requests. Default: auto (off for non-standard endpoints).
- `supportsDeveloperRole` — use the `developer` system role for reasoning models instead of `system`. Default: auto.
- `supportsMultipleSystemMessages` — send system-prompt content as multiple separate blocks instead of merging it into one. Default: `true` for canonical Anthropic endpoints and `false` for unknown or strict-template hosts. Setting it to `true` preserves separate blocks, which is preferred for KV-cache reuse when the trailing prompt changes between calls.
- `sendSessionHeaders` — forward the agent session id as `session_id` and `x-session-id` request headers so OpenAI-compatible relays/proxies can do session-affinity routing and reuse a server-side prompt cache. Default: `false`. Caller-set `headers`/`requestTransform` values are never overwritten.
- `supportsResponsesSessionAffinity` — for `openai-responses`, opt in to forwarding `session_id` and `x-client-request-id` affinity headers to a custom OpenAI-compatible relay. Canonical OpenAI routing remains automatic; known non-OpenAI provider IDs are rejected. Relays whose base URL has a loopback hostname opt in automatically, because the ChatGPT codex backend only reuses a warmed prompt prefix for requests that carry a session identity — set `false` to opt a loopback relay back out. Default: `false` for remote relays.
- `supportsServiceTier` — opt a custom OpenAI-compatible endpoint into `priority`, `flex`, and `scale` request fields. This does not imply ultrafast support.
- `supportsUltrafastTier` — opt a specific model into `service_tier: "ultrafast"` when the endpoint documents that capability. This is independent of `supportsServiceTier`; models without this flag fail closed.
- `supportsUsageInStreaming` — send `stream_options: { include_usage: true }` to receive token usage on streaming responses. Default: `true`.
- `maxTokensField` — `"max_completion_tokens"` or `"max_tokens"`. Default: auto.
- `supportsToolChoice` — emit the `tool_choice` parameter when the caller forces a specific tool. Default: `true`. Set `false` for endpoints that 400 on `tool_choice` (e.g. DeepSeek when reasoning is on).
- `toolChoiceSupport` — the highest `tool_choice` level the endpoint accepts: `"none"` (no `tool_choice` parameter), `"auto"`, `"required"` (any tool), or `"named"` (a specific function). Default: auto-detected. This is the modern enum form of `supportsToolChoice` / `supportsForcedToolChoice`; a model with no explicit value is normalized to `"auto"`.
- `supportsForcedToolChoice` — legacy flag for whether `tool_choice` may force a call (`any` / a named tool). Default: `true`, except known incompatible Anthropic models. Prefer `toolChoiceSupport` on new entries.
- `disableReasoningOnToolChoice` — disable reasoning whenever the request carries `tool_choice` at all (not only a forced call). Default: auto-detected (DeepSeek reasoning models), which covers endpoints that accept `tools` and `tool_choice` but reject `tool_choice` while thinking is enabled.
- `disableReasoningOnForcedToolChoice` — drop `reasoning_effort` / OpenRouter `reasoning` whenever `tool_choice` forces a call. Default: auto (Kimi/Anthropic-fronted endpoints).
- `extraBody` — extra top-level fields merged into every request body (gateway hints, controller selectors, etc.). A `tool_choice` here acts as an endpoint default rather than an override: it applies only on a turn that offers tools and resolved no directive of its own, so forced-tool directives are preserved and deliberate no-tools turns are left untouched.

Reasoning / thinking:

- `supportsReasoningEffort` — accept OpenAI-style `reasoning_effort`. Default: auto for bundled/audited providers and recognized first-party endpoints; `false` for unknown custom endpoints. Set `true` only from provider documentation or probe evidence, and pair it with explicit `reasoning: true` plus `thinking` metadata.
- `reasoningEffortMap` — partial map from internal effort levels (`minimal|low|medium|high|xhigh|max|persistent`) to provider-specific strings (e.g. DeepSeek maps `xhigh -> "max"`).
- `thinkingFormat` — request shape for thinking: `"openai"` (`reasoning_effort`), `"openrouter"` (`reasoning: { effort }`), `"zai"` (`thinking: { type: "enabled" }`), `"qwen"` (top-level `enable_thinking`), or `"qwen-chat-template"` (`chat_template_kwargs.enable_thinking`). Default: `"openai"`.
- `reasoningContentField` — assistant field carrying chain-of-thought: `"reasoning_content"`, `"reasoning"`, or `"reasoning_text"`. Default: auto.
- `requiresReasoningContentForToolCalls` — assistant tool-call turns must round-trip the reasoning field (DeepSeek-R1, Kimi, OpenRouter when reasoning is on). Default: `false`.
- `requiresAssistantContentForToolCalls` — assistant tool-call turns must include non-empty text content (Kimi). Default: `false`.
- `allowsSyntheticReasoningContentForToolCalls` — accept a synthetic placeholder (e.g. `"."`) when an assistant tool-call turn is missing `reasoning_content`. Default: `true`. Set `false` for providers that validate the exact reasoning value (DeepSeek).

Tool / message normalization:

- `requiresToolResultName` — tool-result messages need a `name` field (Mistral). Default: auto.
- `requiresAssistantAfterToolResult` — a user message after a tool result needs an assistant turn in between. Default: auto.
- `requiresThinkingAsText` — convert thinking blocks to text wrapped in `<thinking>` delimiters (Mistral). Default: auto.
- `requiresMistralToolIds` — normalize tool-call ids to exactly 9 alphanumeric chars. Default: auto.
- `supportsStrictMode` — accept the per-tool `strict` field on tool schemas. Default: conservative auto-detect per provider/baseUrl.
- `toolStrictMode` — `"all_strict"` forces strict on every tool, `"none"` forces it off; unset keeps the existing per-tool mixed behavior.

Gateway routing (only applied when `baseUrl` matches the gateway):

- `openRouterRouting.only` / `openRouterRouting.order` — provider routing on `openrouter.ai` (see <https://openrouter.ai/docs/provider-routing>).
- `vercelGatewayRouting.only` / `vercelGatewayRouting.order` — provider routing on `ai-gateway.vercel.sh` (see <https://vercel.com/docs/ai-gateway/models-and-providers/provider-options>).

Provider-level `compat` is the baseline; per-model `compat` is deep-merged on top, with `openRouterRouting`, `vercelGatewayRouting`, and `extraBody` merged as nested objects.
Provider-level keys outside `compat` (all optional):

- `credential` — the only accepted value is `"store"`: the provider's API key is the stored API key credential in `agent.db` rather than an `apiKey`/`apiKeyEnv` pin. It says where the key lives, does not pin a credential row, and is not verified at load time. Provider setup writes it for pasted keys; after `auth login` stores a key, add it by hand. `--force` replacing such an entry with an `apiKeyEnv` reference disables its stored API key when any exist (the setup output reports only confirmed disables), after requiring the env reference to resolve and verifying the rows no longer resolve. A cleanup failure restores the previous provider settings (re-serialized, so comments and key order are not preserved) but cannot restore credential rows already disabled, so those stay disabled; rows whose disable was not confirmed still resolve and remain the provider's credential. Recovery is `gjc accounts list` for inspection and `gjc accounts logout <provider> --all` to delete every stored credential for the provider (including OAuth logins). To restore a working credential, run `/provider` with no arguments in the interactive TUI and paste a literal key, or re-add the provider with an env reference: `/provider add --compat <openai|anthropic> --provider <id> --base-url <url> --api-key-env <ENV> (--model <id> | --discover) --force` (the same flags work on `gjc setup provider`). The add commands reject a raw `--api-key`. A successful env add that leaves stored API keys in place warns that they still take precedence and names `gjc accounts logout <provider> --all` (same breadth); broker-owned stores fail with host-side removal guidance instead. An override-only provider entry may declare `credential: store` on its own. Cannot be combined with `apiKey`/`apiKeyEnv`/`openaiCompat.apiKey`/`openaiCompat.apiKeyEnv`, `auth: none`/`auth: oauth`, or `api: bedrock-converse-stream` at provider or model level.
- `authHeader` — treat the resolved `apiKey` as a raw `Authorization` header value instead of a bearer token. Default: `false`.
- `webSearch` — provider-level web-search routing for the provider's models: `"on"`, `"off"`, or `"auto"` (let the `web_search` tool decide per request).
- `transport` — streaming transport override. The only accepted value is `"pi-native"`, which dispatches every model under the provider through the auth-gateway's `POST /v1/pi/stream` endpoint instead of the per-provider SDK. The provider's `baseUrl` must point at a compatible `gjc auth-gateway`, and `apiKey` must carry the gateway bearer.
- `openaiCompat` — local OpenAI-compatible endpoint descriptor (`baseUrl` required, plus optional `apiKey` / `apiKeyEnv`) used by the local-provider smoke check.
- `disableImplicitDiscovery` — set `true` to skip the inferred OpenAI-compatible `GET /v1/models` discovery that would otherwise auto-enable for a custom provider with an OpenAI-family `api` and a `baseUrl`. Explicit `discovery:` blocks still apply. Used by seeded presets such as HaryAI.

### Anthropic compatibility (`anthropic-messages`)

For `anthropic-messages` models, `compat.promptCacheMode` and `compat.supportsLongCacheRetention` are configurable at provider, model, and `modelOverrides` levels. Provider-level `compat` is the baseline; model and override values merge on top.

Prompt-cache modes:

- `automatic` — emit one top-level `cache_control` marker and let the Anthropic-compatible endpoint advance the breakpoint as the conversation grows.
- `explicit` — emit block-level breakpoints instead. Use this for endpoints that reject top-level `cache_control` but support Anthropic's explicit content-block markers.
- `none` — emit no generated Anthropic cache controls. Per-request or configured `cacheRetention: none` also disables generated caching.

Without an explicit mode, canonical Anthropic endpoints default to `automatic`, Claude-family model ids on non-canonical compatible endpoints default to `explicit`, and unknown non-Claude compatible endpoints default to `none`. Non-canonical endpoints get the default ~5m lifetime unless they opt into `supportsLongCacheRetention: true`. When `long` retention is requested (the default) against a compatible endpoint that leaves `supportsLongCacheRetention` unset, GJC omits `ttl` and logs a warning once per provider session naming the provider and model; set the flag to `true` for gateways that forward `ttl: "1h"` (idle gaps of 5-60 minutes then keep hitting the cache instead of rewriting the whole prefix), or to `false` to acknowledge the ~5m lifetime and silence the warning. Set `promptCacheMode: automatic` only when a gateway is known to pass through Anthropic's top-level cache control without adding conflicting block markers.

If a gateway attaches enough cache markers of its own that ours push the request past Anthropic's four-breakpoint limit, Anthropic rejects it with `A maximum of 4 blocks with cache_control may be provided.` Those extra markers are not visible in the request GJC builds, so the limit is handled at runtime rather than predicted. Because the rejection means "too many" rather than "none allowed", recovery reduces the generated breakpoints one step at a time: `explicit` mode normally emits two markers (a conversation-prefix anchor and a current-turn refresh point), so the first retry keeps only the prefix anchor, and generated caching is disabled entirely only if that is rejected too. The reduced setting persists for the rest of the provider session, so an endpoint with one free slot keeps caching its conversation prefix instead of losing caching altogether. Set `promptCacheMode: none` on a gateway that never has a free slot to skip the wasted attempts.

```yaml
providers:
  corp-anthropic:
    baseUrl: https://proxy.example.com/anthropic
    apiKeyEnv: CORP_ANTHROPIC_API_KEY
    api: anthropic-messages
    compat:
      promptCacheMode: explicit
      supportsLongCacheRetention: false
    models:
      - id: claude-sonnet-4-5
        contextWindow: 200000
        maxTokens: 8192
```

Other Anthropic-side compatibility knobs such as `disableAdaptiveThinking` and `supportsEagerToolInputStreaming` remain built-in catalog metadata rather than `models.yml` fields. `disableStrictTools` stays a provider-level setting (below).

### Local audio with GPT-6.3 Astra

On official Codex login and OpenAI Responses, attach a recording with a workspace mention such as `@voice.wav` or `@"first take.wav"`, paste its workspace path in the TUI, or pass an explicit CLI file argument:

```sh
gjc --model openai-codex/gpt-6.3-astra -p @voice.wav 'Transcribe the speaker and describe the background sounds.'
```

In WSL, use a workspace path such as `/mnt/c/project/voice.wav`. Pasted Windows drive and UNC paths stay literal.

In the TUI, pasting a single recording or video path as text inserts it without opening a menu, even for a temporary file named `clipboard-…`. Use `@voice.wav` to attach it explicitly. For multiple eligible paths, choose whether to attach them or paste the text. The selector waits for your choice; Esc pastes the original text. GJC checks the tracks on submission: audio-only WebM is a recording, while WebM with a video track follows the video path and may send frames.

Unlike video previews, **standalone audio sends the recording to OpenAI** as `input_audio`. The `video_read` tool is not required. Explicit CLI file arguments can be outside the workspace. In prompts use exact paths inside the workspace. For a long recording, ask the `read` tool for a specific interval such as `meeting.flac:90-120` instead of attaching the whole file. Use local paths, not remote URLs. ACP supports text mentions, not native audio blocks.

Install `ffprobe` and `ffmpeg` on `PATH`. GJC can send verified WAV, MP3, M4A, Ogg/Opus and audio-only WebM directly, including any embedded tags. Extracted clips omit source tags and chapters. It converts clips, FLAC, AAC, AIFF, WMA and oversized inputs to mono MP3. Recordings and clips are limited to 20 minutes, and share the audio and inline limits below with video extracts. A local session can replay the recording from its blob store. HTML, text dumps and JSON print events omit hidden audio. Remote compaction omits standalone audio; attach it again when needed. Blocking images or running in confinement disables audio attachments. Declaring `audio` on an unsupported model or a gateway does not enable transmission.

### Local video

With `ffprobe` and `ffmpeg` on `PATH`, mention `@recording.mp4` in a prompt inside the workspace, or pass an explicit file argument. Models that accept image input and can call tools can use video, except Kiro and Devin ACP; text-only models and those excluded providers receive a clear message that video frames cannot be sent.

```sh
gjc --model anthropic/claude-sonnet-4-5 -p @recording.mp4 "What changes between 4 and 6 seconds?"
gjc --model openai/gpt-6.3-astra -p @recording.mp4 "When does the demo start?"
```

Pasting a single ordinary video path in the TUI inserts text, not an attachment. Use `@recording.mp4` for an explicit attachment. For multiple eligible video paths, choose **Attach media** or press Esc to paste the text. Selecting files in Finder and using the clipboard paste action counts as confirmation. Finder file selections are not read when the clipboard uses the SSH transport; paste the path as text instead. A Finder path is not pasted if its name contains an `@` mention of another file. GJC checks the tracks at submission, not when inserting the mention. Supported containers: MP4, MOV, MKV, WebM, M4V, AVI and WMV. Audio-only WebM follows the recording path.

With both `read` and `video_read` enabled, an eligible image-capable model can also [read a workspace video](tools/read.md#local-videos) without a prior mention. For example, ask “Find the screen recording and tell me what happened at 5 seconds.” To explicitly attach a file outside the workspace, use a separate CLI file argument as shown above.

On Windows, both binaries must support the `fd` input protocol (check `ffprobe -protocols` and `ffmpeg -protocols`). GJC passes a verified, seekable file handle to each decoder instead of letting it reopen the attachment path.

**Google inline video (`google/gemini-*` and `google-ai-ultra/gemini-*`).** Gemini models whose catalog entry declares `video` input send the verified file itself as inline base64 on the official `https://generativelanguage.googleapis.com/v1beta` GenerateContent and Interactions routes. Accepted MIME types come from the [Gemini video understanding guide](https://ai.google.dev/gemini-api/docs/video-understanding): `video/mp4`, `video/mpeg`, `video/mov`, `video/avi`, `video/x-flv`, `video/mpg`, `video/webm`, `video/wmv`, and `video/3gpp`. GJC counts the encoded base64 and the complete serialized request (prompt, system instructions, tools, and history) against the documented 20 MB inline request ceiling, sending the newest videos inline first. Oversized videos, unsupported MIME types, changed or deleted source files, and unverified routes (custom base URLs, proxies, and Vertex AI) fall back to sampled frames or a short text note so older videos do not grow every later request. The file is re-read and identity-checked immediately before each request; inline bytes are never written to session history, logs, or exports. Vertex AI remains on sampled frames because its inline video route is not verified here.

**Sampled frames (eligible image-capable models and proxies).** GJC automatically sends up to eight timestamped JPEG samples as ordinary images, not the MP4. The local `video_read` function requests another interval from the original file (up to 12 frames per read). Previews are silent; for events between samples, request another interval. Providers receive frame images through their existing image paths, including images in tool results where supported, and existing placeholders where a tool result cannot carry images. Short events can be missed; specify the time range of interest. Kiro is excluded because its wire messages accept images only on limited user-input slots and its tool results are text-only, so sampled frames cannot be delivered reliably. Devin ACP is excluded because it runs its own agent and tools, so the local `video_read` follow-up tool is not callable there.

**Audio stays limited to GPT-6.3 Astra.** Only models where `modelSupportsAudioInput` is already true (official OpenAI Responses and official ChatGPT Codex endpoints for Astra) receive soundtracks. Elsewhere the model is told sound was not included and cannot request audio. Declaring `audio` on another model or gateway does not enable transmission.

**OpenAI native route (`openai/gpt-6.3-astra`).** GJC sends an opaque video ID. Astra requests metadata, frames and audio intervals using [native client-side `video_read`](https://developers.openai.com/api/docs/guides/tools-video-understanding). This requires `compat.supportsVideoRead: true`, `openai-responses` and the default or official `https://api.openai.com` endpoint. Setting the flag cannot enable the native tool on Codex login, Azure, a proxy, or another model; those routes use sampled frames instead.

**Privacy and replay.** Samples and requested extracts **are sent to the selected model provider** and can be replayed in later requests. On the verified Google inline route, the full video bytes are attached to that request only; they are re-read from the original file with source-identity checks and are not stored in session history, logs, or exports. Elsewhere GJC neither uploads the original video nor copies it into the session. This avoids retaining a second full recording. Previously saved samples may still replay, but new intervals require the unchanged original at its original location. After moving or editing a video, read or attach it again. Attachments stay scoped to the active branch and transport. Remote compaction can restore a missing reference or preview on the next question. Session history stores local paths, file identities and media blob references; HTML exports omit those private fields and hidden extracts. Disabling `video_read`, blocking images or running in confinement prevents …

Each native read is limited to 16,384 frames. Images are limited to 50 MiB before encoding, audio URLs to 50 MiB including encoding, and audio containers to 64 MiB per request after base64 decoding. Separately, GJC budgets 60 MiB of decoded sound (48,000 bytes per second, about 21 minutes 51 seconds total) across recordings and video soundtracks. When necessary, it omits older audio from the request without deleting local history. An unprobed recording with no readable duration counts as 20 minutes. All inline media URLs together, including replay, must stay below 512 MiB. When Astra requests several video reads in one turn, GJC runs them one at a time so each decoder accounts for media already returned.

### Persistent reasoning (`gpt-6.3-astra`)

`gpt-6.3-astra` on `openai` (`openai-responses`) and `openai-codex` (`openai-codex-responses`) supports the opt-in `persistent` thinking level, selected with `--thinking persistent`, `:persistent`, or the thinking selector. Persistent mode is not a reasoning depth: when the selected model does not advertise it, the request falls back to the model's default thinking level instead of sending it.

Persistent mode is opt-in twice. An endpoint advertising only `persistent` never makes it a default: startup and ordinary effort clamping stay on the standard depths, and only an explicit selection sends it. The first-party `api.openai.com` and `chatgpt.com/backend-api` routes are the only endpoints assumed to implement the persistent contract; a custom Responses-compatible base URL must declare `reasoningEffortMap.persistent` in its `compat` block to opt the endpoint in. Without that declaration a persistent request is rejected instead of sending the experimental field and hosted clock tool to an endpoint that may not implement them.

For a persistent request, both providers omit `reasoning.effort` and send:

```json
{
  "reasoning": {
    "experimental": {
      "persistent": { "deadline": "24h" }
    }
  },
  "tools": [{ "type": "clock" }]
}
```

The hosted `clock` tool is appended to the existing tool roster (or becomes the only tool when none were supplied). The stream idle/first-event watchdog uses the 24-hour server deadline as its built-in fallback in persistent mode only; explicit model timeouts, caller options, and environment overrides still take precedence, while ordinary requests keep the shared OpenAI-family default.

This shape follows the official Responses API contract:

- [Responses create API reference](https://developers.openai.com/api/reference/resources/responses/methods/create)
- [Reasoning guide](https://developers.openai.com/api/docs/guides/reasoning)


### Strict tool schemas (`disableStrictTools`)

Anthropic's API supports a `strict` field on tool definitions that forces the model to always follow the provided schema exactly. This is enabled by default for all `anthropic-messages` providers because it guarantees schema conformance in agentic systems.

Third-party providers that front the Anthropic API (AWS Bedrock, Azure, self-hosted proxies) do not always implement this field and will reject requests that include it. Set `disableStrictTools: true` at the provider level to opt out:

```yaml
providers:
  bedrock-anthropic:
    baseUrl: https://bedrock-runtime.us-east-1.amazonaws.com/anthropic
    apiKey: AWS_BEARER_TOKEN
    api: anthropic-messages
    disableStrictTools: true
    models:
      - id: anthropic-model-sonnet-4-20250514
        name: Anthropic model Sonnet 4 (Bedrock)
        input: [text, image]
        contextWindow: 200000
        maxTokens: 16384
        cost:
          input: 3.00
          output: 15.00
          cacheRead: 0.30
          cacheWrite: 3.75
```

`disableStrictTools` is a provider-level flag that applies to all models in the provider.

Tool schemas going on the wire are normalized by the unified flow in
`packages/ai/src/utils/schema/normalize.ts` (Google/CCA/MCP dispatchers
plus the OpenAI strict-mode sanitize+enforce pipeline). See
[`ai-schema-normalize.md`](./ai-schema-normalize.md) for the strict-mode
edge cases (local `$ref` inlining, single-item `allOf` collapse,
`anyOf`-wrapper description hoist, enum/const primitive-type inference)
and the per-provider dispatcher mapping.
## Practical examples

### Local OpenAI-compatible endpoint (no auth)

```yaml
providers:
  local-openai:
    baseUrl: http://127.0.0.1:8000/v1
    auth: none
    api: openai-completions
    models:
      - id: Qwen/Qwen2.5-Coder-32B-Instruct
        name: Qwen 2.5 Coder 32B (local)
```

### Hosted proxy with env-based key

```yaml
providers:
  anthropic-proxy:
    baseUrl: https://proxy.example.com/anthropic
    apiKey: ANTHROPIC_PROXY_API_KEY
    api: anthropic-messages
    authHeader: true
    disableStrictTools: true  # if the proxy doesn't support strict tool schemas
    models:
      - id: anthropic-model-sonnet-4-20250514
        name: Anthropic model Sonnet 4 (Proxy)
        reasoning: true
        input: [text, image]
```

### Override built-in provider route + model metadata

```yaml
providers:
  openrouter:
    baseUrl: https://my-proxy.example.com/v1
    headers:
      X-Team: platform
    modelOverrides:
      anthropic/anthropic-model-sonnet-4:
        name: Sonnet 4 (Corp)
        compat:
          openRouterRouting:
            only: [anthropic]
```

## Legacy consumer caveat

Most model configuration now flows through `models.yml` via `ModelRegistry`. Explicit `.json` / `.jsonc` paths remain supported only when passed programmatically to `ModelRegistry`; the default user config is `~/.gjc/agent/models.yml`.

## Failure mode

If `models.yml` fails schema or validation checks:

- registry keeps operating with built-in models
- error is exposed via `ModelRegistry.getError()` and surfaced in UI/notifications
