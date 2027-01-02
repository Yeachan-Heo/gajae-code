import * as fs from "node:fs";
import * as path from "node:path";
import {
	$credentialEnv,
	$pickCredentialEnv,
	assertEndpointConfiguration,
	type EndpointConfiguration,
	extractHttpStatusFromError,
	getTrustedHomeDir,
	readEndpointConfiguration,
} from "@gajae-code/utils";
import {
	attachProviderSafetyStopModelIdentity,
	copyProviderSafetyStopAdapterInvocation,
	isProviderSafetyStopModelTrusted,
	withProviderSafetyStopAdapterInvocation,
} from "./adapter-internals/provider-safety-stop";
import { assertManagedAttempt, classifyFallbackTrigger, type TransportFailureFacts } from "./utils/fallback-transport";

const managedAttemptValidated = Symbol("managedAttemptValidated");

function hasValidatedManagedAttempt(options: object | undefined): boolean {
	return (options as Record<symbol, unknown> | undefined)?.[managedAttemptValidated] === true;
}

function markManagedAttemptValidated<T extends object>(options: T): T {
	return Object.assign(options, { [managedAttemptValidated]: true });
}

import { CustomApiRegistry, resolveCustomApi } from "./api-registry";
import {
	Effort,
	getMiniMaxThinkingMode,
	isMiniMaxM4AnthropicModel,
	mapEffortToAnthropicAdaptiveEffort,
	mapEffortToGoogleThinkingLevel,
	requireSupportedEffort,
	type StandardEffort,
} from "./model-thinking";
import type { BedrockOptions } from "./providers/amazon-bedrock";
import type { AnthropicOptions } from "./providers/anthropic";
import type { AntigravityAcpOptions } from "./providers/antigravity-acp";
import {
	hasAwsInstanceProfileCredentialSource,
	hasResolvableAwsProfileSource,
	isValidBedrockBearerToken,
	readAwsStaticEnvironmentCredentials,
} from "./providers/aws-credential-config";
import type { CursorOptions } from "./providers/cursor";
import type { DevinAcpOptions } from "./providers/devin-acp";
import type { GoogleOptions } from "./providers/google";
import { getVertexCredentialSource, isValidVertexLocation } from "./providers/google-auth";
import type { GoogleInteractionsOptions } from "./providers/google-interactions";
import type { GoogleVertexOptions } from "./providers/google-vertex";
import type { KiroCodeWhispererOptions } from "./providers/kiro-codewhisperer";
import type { OllamaChatOptions } from "./providers/ollama";
import type { OpenAICompletionsOptions } from "./providers/openai-completions";
// Heavy provider stream functions are imported lazily via register-builtins,
// which wraps each provider module in a dynamic import. Thin provider routing
// modules are also loaded lazily below by returning an outer stream and piping
// the dynamically imported inner stream into it.
import {
	streamAnthropic,
	streamAntigravityAcp,
	streamAzureOpenAIResponses,
	streamBedrock,
	streamCursor,
	streamDevinAcp,
	streamGoogle,
	streamGoogleVertex,
	streamKiroCodeWhisperer,
	streamOllama,
	streamOpenAICodexResponses,
	streamOpenAICompletions,
	streamOpenAIResponses,
} from "./providers/register-builtins";
import type {
	Api,
	AssistantMessage,
	AssistantMessageEvent,
	AuthRetryCredential,
	Context,
	FetchImpl,
	Model,
	OptionsForApi,
	SimpleStreamOptions,
	StreamOptions,
	ThinkingBudgets,
	ToolChoice,
} from "./types";
import { AssistantMessageEventStream } from "./utils/event-stream";
import { isFoundryEnabled } from "./utils/foundry";

function assertCustomApiRegistryActive(registry: CustomApiRegistry | undefined): void {
	if (registry !== undefined) CustomApiRegistry.assertActive(registry);
}

function isBuiltInApi(api: Api): boolean {
	switch (api) {
		case "openai-completions":
		case "openai-responses":
		case "openai-codex-responses":
		case "azure-openai-responses":
		case "anthropic-messages":
		case "bedrock-converse-stream":
		case "google-generative-ai":
		case "google-interactions":
		case "google-vertex":
		case "ollama-chat":
		case "cursor-agent":
		case "devin-acp":
		case "antigravity-acp":
		case "kiro-codewhisperer-stream":
			return true;
		default:
			return false;
	}
}

function hasVertexAdcCredentials(): boolean {
	const gacPath = $credentialEnv("GOOGLE_APPLICATION_CREDENTIALS");
	if (gacPath) return fs.existsSync(gacPath);
	return fs.existsSync(path.join(getTrustedHomeDir(), ".config", "gcloud", "application_default_credentials.json"));
}

type KeyResolver = string | ((endpointConfiguration?: EndpointConfiguration) => string | undefined);

export type EnvApiKeyCredentialSource =
	| { kind: "environment"; name: string }
	| { kind: "google-adc"; source: "explicit-file" | "default-file" | "metadata-server" }
	| { kind: "aws"; source: "bearer-token" | "environment-credentials" | "profile" | "instance-profile" }
	| { kind: "unknown" };

const serviceProviderMap: Record<string, KeyResolver> = {
	"alibaba-token-plan": "ALIBABA_TOKEN_PLAN_API_KEY",
	openai: () => $credentialEnv("OPENAI_API_KEY"),
	google: "GEMINI_API_KEY",
	groq: "GROQ_API_KEY",
	cerebras: "CEREBRAS_API_KEY",
	xai: "XAI_API_KEY",
	fireworks: "FIREWORKS_API_KEY",
	firepass: "FIREPASS_API_KEY",
	fugu: "FUGU_API_KEY",
	openrouter: "OPENROUTER_API_KEY",
	kilo: "KILO_API_KEY",
	"vercel-ai-gateway": "AI_GATEWAY_API_KEY",
	zai: "ZAI_API_KEY",
	"glm-zcode": "GLM_ZCODE_API_KEY",
	"jetbrains-junie": "JUNIE_API_KEY",
	mistral: "MISTRAL_API_KEY",
	minimax: "MINIMAX_API_KEY",
	"minimax-code": "MINIMAX_CODE_API_KEY",
	"commandcode-goat": "CMD_API_KEY",
	"minimax-code-cn": "MINIMAX_CODE_CN_API_KEY",
	"opencode-go": "OPENCODE_API_KEY",
	"opencode-zen": "OPENCODE_API_KEY",
	cursor: "CURSOR_ACCESS_TOKEN",
	deepseek: "DEEPSEEK_API_KEY",
	deepinfra: "DEEPINFRA_API_KEY",
	"openai-codex": "OPENAI_CODEX_OAUTH_TOKEN",
	"azure-openai": "AZURE_OPENAI_API_KEY",
	"azure-openai-responses": "AZURE_OPENAI_API_KEY",
	exa: "EXA_API_KEY",
	jina: "JINA_API_KEY",
	brave: "BRAVE_API_KEY",
	perplexity: "PERPLEXITY_API_KEY",
	tavily: "TAVILY_API_KEY",
	parallel: "PARALLEL_API_KEY",
	kagi: "KAGI_API_KEY",
	keenable: "KEENABLE_API_KEY",
	specstream: "SPECSTREAM_API_KEY",
	sofya: "SOFYA_API_KEY",
	contextdev: "CONTEXT_DEV_API_KEY",
	tinyfish: "TINYFISH_API_KEY",
	searchapi: "SEARCHAPI_API_KEY",
	serpapi: "SERPAPI_API_KEY",
	olostep: "OLOSTEP_API_KEY",
	automatio: "AUTOMATIO_API_KEY",
	// Kiro API keys use the ksk_ prefix; preserve the AWS bearer fallback for OAuth.
	kiro: () => {
		const apiKey = $credentialEnv("KIRO_API_KEY");
		return apiKey?.trim().startsWith("ksk_") && !/[\x00-\x1f\x7f]/.test(apiKey)
			? apiKey
			: $credentialEnv("AWS_BEARER_TOKEN_KIRO");
	},
	// GitHub Copilot uses GitHub personal access token
	"github-copilot": () => $pickCredentialEnv("COPILOT_GITHUB_TOKEN", "GH_TOKEN", "GITHUB_TOKEN"),
	// Foundry mode optionally switches Anthropic auth to enterprise gateway credentials.
	anthropic: endpointConfiguration =>
		isFoundryEnabled(endpointConfiguration)
			? $pickCredentialEnv("ANTHROPIC_FOUNDRY_API_KEY", "ANTHROPIC_OAUTH_TOKEN", "ANTHROPIC_API_KEY")
			: $pickCredentialEnv("ANTHROPIC_OAUTH_TOKEN", "ANTHROPIC_API_KEY"),
	"gitlab-duo": "GITLAB_TOKEN",
	// Vertex AI supports either GOOGLE_CLOUD_API_KEY or Application Default Credentials.
	"google-vertex": endpointConfiguration => {
		const googleCloudApiKey = $credentialEnv("GOOGLE_CLOUD_API_KEY");
		if (googleCloudApiKey) return googleCloudApiKey;

		const hasCredentials = hasVertexAdcCredentials();
		const hasProject = !!(
			readEndpointConfiguration(endpointConfiguration, "GOOGLE_CLOUD_PROJECT") ||
			readEndpointConfiguration(endpointConfiguration, "GCLOUD_PROJECT")
		);
		const hasLocation = !!readEndpointConfiguration(endpointConfiguration, "GOOGLE_CLOUD_LOCATION");
		if (hasCredentials && hasProject && hasLocation) {
			return "<authenticated>";
		}
	},
	// Advertise only credential sources implemented by the Bedrock request path.
	// ECS and IRSA remain unavailable until matching resolvers are implemented.
	"amazon-bedrock": () => {
		const bearerToken = $credentialEnv("AWS_BEARER_TOKEN_BEDROCK");
		if (bearerToken) return isValidBedrockBearerToken(bearerToken) ? "<authenticated>" : undefined;
		if (readAwsStaticEnvironmentCredentials() || hasResolvableAwsProfileSource()) {
			return "<authenticated>";
		}
	},
	synthetic: "SYNTHETIC_API_KEY",
	"cloudflare-ai-gateway": "CLOUDFLARE_AI_GATEWAY_API_KEY",
	huggingface: () => $pickCredentialEnv("HUGGINGFACE_HUB_TOKEN", "HF_TOKEN"),
	litellm: "LITELLM_API_KEY",
	moonshot: "MOONSHOT_API_KEY",
	nvidia: "NVIDIA_API_KEY",
	nanogpt: "NANO_GPT_API_KEY",
	"lm-studio": "LM_STUDIO_API_KEY",
	omlx: "OMLX_API_KEY",
	"rapid-mlx": "RAPID_MLX_API_KEY",
	ollama: "OLLAMA_API_KEY",
	"ollama-cloud": "OLLAMA_CLOUD_API_KEY",
	"llama.cpp": "LLAMA_CPP_API_KEY",
	qianfan: "QIANFAN_API_KEY",
	"qwen-portal": () => $pickCredentialEnv("QWEN_OAUTH_TOKEN", "QWEN_PORTAL_API_KEY"),
	together: "TOGETHER_API_KEY",
	zenmux: "ZENMUX_API_KEY",
	opengateway: "OPENGATEWAY_API_KEY",
	bizrouter: "BIZROUTER_API_KEY",
	mara: "MARA_API_KEY",
	venice: "VENICE_API_KEY",
	vllm: "VLLM_API_KEY",
	sglang: "SGLANG_API_KEY",
	xiaomi: "XIAOMI_API_KEY",
};

const functionResolverEnvNames: Record<string, readonly string[]> = {
	openai: ["OPENAI_API_KEY"],
	kiro: ["KIRO_API_KEY", "AWS_BEARER_TOKEN_KIRO"],
	"github-copilot": ["COPILOT_GITHUB_TOKEN", "GH_TOKEN", "GITHUB_TOKEN"],
	"google-vertex": ["GOOGLE_CLOUD_API_KEY"],
	"amazon-bedrock": ["AWS_BEARER_TOKEN_BEDROCK"],
	huggingface: ["HUGGINGFACE_HUB_TOKEN", "HF_TOKEN"],
	"qwen-portal": ["QWEN_OAUTH_TOKEN", "QWEN_PORTAL_API_KEY"],
};

function anthropicEnvApiKeyNames(foundry: boolean): readonly string[] {
	return foundry
		? ["ANTHROPIC_FOUNDRY_API_KEY", "ANTHROPIC_OAUTH_TOKEN", "ANTHROPIC_API_KEY"]
		: ["ANTHROPIC_OAUTH_TOKEN", "ANTHROPIC_API_KEY"];
}

function getFunctionResolverEnvNames(
	provider: string,
	endpointConfiguration?: EndpointConfiguration,
): readonly string[] {
	if (provider === "anthropic") return anthropicEnvApiKeyNames(isFoundryEnabled(endpointConfiguration));
	return functionResolverEnvNames[provider] ?? [];
}

/**
 * Every environment variable name {@link getEnvApiKey} may read for a provider,
 * whether set or not, in precedence order. Static: no environment value is read,
 * and Anthropic lists its default (non-Foundry) names.
 */
export function listEnvApiKeyNames(provider: string): readonly string[] {
	const resolver = serviceProviderMap[provider];
	if (typeof resolver === "string") return [resolver];
	if (provider === "anthropic") return anthropicEnvApiKeyNames(false);
	return functionResolverEnvNames[provider] ?? [];
}

/**
 * Get API key for provider from known environment variables, e.g. OPENAI_API_KEY.
 *
 * Provider authentication intentionally excludes cwd/.env values. Project dotenv files are
 * loaded into $env for app/tool execution, but must not silently fund GJC model requests.
 */
export function getEnvApiKey(provider: string, endpointConfiguration?: EndpointConfiguration): string | undefined {
	assertEndpointConfiguration(endpointConfiguration);
	const resolver = serviceProviderMap[provider];
	if (typeof resolver === "string") {
		return $credentialEnv(resolver);
	}
	return resolver?.(endpointConfiguration);
}

/**
 * List configured environment variable names consulted for a provider's
 * environment credential. Values are never returned. This intentionally uses
 * the same credential-only environment reader as {@link getEnvApiKey}.
 */
export function getEnvApiKeyEnvNames(provider: string, endpointConfiguration?: EndpointConfiguration): string[] {
	assertEndpointConfiguration(endpointConfiguration);
	const resolver = serviceProviderMap[provider];
	const names =
		typeof resolver === "string" ? [resolver] : getFunctionResolverEnvNames(provider, endpointConfiguration);
	return names.filter(name => {
		const value = $credentialEnv(name);
		if (value === undefined) return false;
		if (provider === "kiro" && name === "KIRO_API_KEY") {
			return value.trim().startsWith("ksk_") && !/[\x00-\x1f\x7f]/.test(value);
		}
		if (provider === "amazon-bedrock" && name === "AWS_BEARER_TOKEN_BEDROCK") {
			return isValidBedrockBearerToken(value);
		}
		return true;
	});
}

/** Describe the selected source without exposing credential values or unvalidated ADC files. */
export async function getEnvApiKeyCredentialSource(
	provider: string,
	options?: { fetch?: FetchImpl; endpointConfiguration?: EndpointConfiguration },
): Promise<EnvApiKeyCredentialSource | undefined> {
	return (await getEnvApiKeyCredentialSources(provider, options))[0];
}

/** Enumerate usable credential candidates in provider dispatch precedence without exposing credentials. */
export async function getEnvApiKeyCredentialSources(
	provider: string,
	options?: { fetch?: FetchImpl; endpointConfiguration?: EndpointConfiguration },
): Promise<EnvApiKeyCredentialSource[]> {
	const sources: EnvApiKeyCredentialSource[] = getEnvApiKeyEnvNames(provider, options?.endpointConfiguration).map(
		(name): EnvApiKeyCredentialSource =>
			provider === "amazon-bedrock" && name === "AWS_BEARER_TOKEN_BEDROCK"
				? { kind: "aws", source: "bearer-token" }
				: { kind: "environment", name },
	);

	if (provider === "google-vertex") {
		const project =
			readEndpointConfiguration(options?.endpointConfiguration, "GOOGLE_CLOUD_PROJECT") ||
			readEndpointConfiguration(options?.endpointConfiguration, "GCLOUD_PROJECT");
		const location = readEndpointConfiguration(options?.endpointConfiguration, "GOOGLE_CLOUD_LOCATION");
		if (project && location && isValidVertexLocation(location)) {
			const source = await getVertexCredentialSource({ fetch: options?.fetch });
			if (source) sources.push({ kind: "google-adc", source });
		}
	} else if (provider === "amazon-bedrock") {
		const bearerToken = $credentialEnv("AWS_BEARER_TOKEN_BEDROCK");
		if (bearerToken && !isValidBedrockBearerToken(bearerToken)) return sources;
		if (readAwsStaticEnvironmentCredentials()) {
			sources.push({ kind: "aws", source: "environment-credentials" });
		}
		if (hasResolvableAwsProfileSource()) sources.push({ kind: "aws", source: "profile" });
		if (await hasAwsInstanceProfileCredentialSource({ fetch: options?.fetch })) {
			sources.push({ kind: "aws", source: "instance-profile" });
		}
	}

	return sources;
}

/** Resolve Vertex ADC provenance, including metadata-server credentials, without acquiring a token. */
export async function getGoogleVertexCredentialSource(options?: {
	fetch?: FetchImpl;
	endpointConfiguration?: EndpointConfiguration;
}): Promise<EnvApiKeyCredentialSource | undefined> {
	return (await getEnvApiKeyCredentialSources("google-vertex", options))[0];
}

/** Name of the environment variable whose value is selected by `getEnvApiKey`, when identifiable. */
export async function getEnvApiKeyEnvName(
	provider: string,
	endpointConfiguration?: EndpointConfiguration,
): Promise<string | undefined> {
	const source = await getEnvApiKeyCredentialSource(provider, { endpointConfiguration });
	return source?.kind === "environment" ? source.name : undefined;
}

/**
 * Enumerate every provider that has an env-var fallback for `getEnvApiKey`.
 * Used by `gjc auth-broker migrate --include-env` to discover env-sourced keys
 * that should be uploaded to the broker.
 */
export function listProvidersWithEnvKey(): string[] {
	return Object.keys(serviceProviderMap);
}

/**
 * Subscription-style providers whose "subscription" is delivered as an API key
 * (created at https://opencode.ai/auth), not a separate OAuth/session token.
 * Used to give OpenCode users an accurate headless auth diagnostic (#755).
 */
const OPENCODE_SUBSCRIPTION_PROVIDERS = new Set(["opencode-go", "opencode-zen"]);
const API_KEY_LOGIN_PROVIDERS = new Set(["commandcode-goat"]);

/**
 * Provider-specific credential guidance appended to "no credential" errors.
 *
 * Headless GJC has no interactive `/login` TUI, so a bare "No API key" /
 * "No credentials" error left users — OpenCode Go subscribers especially
 * (#755) — unsure what signal GJC actually reads. OpenCode subscriptions are
 * themselves API keys, so this names the env var GJC reads for the provider,
 * warns that a project `.env` is intentionally ignored for provider
 * credentials, and points OpenCode users at one-time interactive CLI credential capture.
 *
 * Returns an empty string when the provider has no env-var key and no special
 * handling, so callers can append it unconditionally.
 */
export function formatProviderCredentialHint(provider: string): string {
	const resolver = serviceProviderMap[provider];
	const envVar = typeof resolver === "string" ? resolver : undefined;
	const isOpenCodeSubscription = OPENCODE_SUBSCRIPTION_PROVIDERS.has(provider);
	const isApiKeyLoginProvider = API_KEY_LOGIN_PROVIDERS.has(provider);
	const parts: string[] = [];
	if (isOpenCodeSubscription) {
		parts.push(
			"OpenCode subscriptions authenticate with an API key (created at https://opencode.ai/auth), not a separate session/OAuth token.",
		);
	}
	if (isApiKeyLoginProvider) {
		parts.push("Command Code GOAT uses an API key from https://commandcode.ai/studio/#api-keys.");
	}
	if (provider === "jetbrains-junie") {
		parts.push(
			"JetBrains AI (Junie) authenticates with an access token generated at https://junie.jetbrains.com/cli; there is no OAuth login for this provider.",
		);
	}
	if (envVar) {
		parts.push(
			`Headless GJC reads this provider's key from ${envVar} (exported in your shell or set in ~/.gjc/.env).`,
		);
		parts.push("A value set only in a project .env is intentionally ignored for provider credentials.");
	}
	if (isOpenCodeSubscription) {
		parts.push(
			`Or run \`gjc auth-broker login ${provider}\` once before headless/print mode to store the key interactively.`,
		);
	}
	return parts.join(" ");
}
function pipeAssistantStream(
	outer: AssistantMessageEventStream,
	inner: AssistantMessageEventStream,
	signal?: AbortSignal,
	onStreamCreated?: () => void,
): () => void {
	const iteration = closableIteration(inner);
	void (async () => {
		try {
			let admitted = false;
			const markAdmission = (): void => {
				if (admitted) return;
				admitted = true;
				onStreamCreated?.();
			};
			for await (const event of iteration.events) {
				if (iteration.isClosed()) break;
				if (event.type !== "start") markAdmission();
				outer.push(event);
				// The inner provider stream owns abort semantics (it receives the
				// same signal), but stop forwarding as soon as the consumer
				// aborted so a misbehaving inner stream cannot keep the pipe
				// buffering events indefinitely.
				if (signal?.aborted && !outer.done) {
					outer.end(await inner.result());
					return;
				}
			}
			// A closed consumer still gets a settled result: the provider ends
			// its stream once its cleanup runs, exactly as without the close.
			if (iteration.isClosed()) markAdmission();
			if (!outer.done) outer.end(await inner.result());
		} catch (error) {
			outer.fail(error);
		}
	})();
	return iteration.close;
}

interface ClosableIteration {
	events: AssistantMessageEventStream;
	isClosed(): boolean;
	close(): void;
}

/**
 * Iterate a provider stream on behalf of an outer stream's consumer.
 *
 * `close()` stops the iteration even while it is parked waiting for the next
 * event and runs the inner stream's own `onConsumerClose` cleanup. Aborting the
 * request signal alone never reaches a provider that cleans up only through
 * that hook.
 */
function closableIteration(inner: AssistantMessageEventStream): ClosableIteration {
	let closed = false;
	return {
		events: inner,
		isClosed: () => closed,
		close: () => {
			if (closed) return;
			closed = true;
			inner.closeConsumers();
		},
	};
}

export function streamFromLazyImport(
	createInner: () => Promise<AssistantMessageEventStream>,
	signal?: AbortSignal,
	onStreamCreated?: () => void,
): AssistantMessageEventStream {
	const outer = new AssistantMessageEventStream();
	void (async () => {
		try {
			const inner = await createInner();
			pipeAssistantStream(outer, inner, signal, onStreamCreated);
		} catch (error) {
			outer.fail(error);
		}
	})();
	return outer;
}

/**
 * Build an actionable "missing API key" error for a provider, used by the
 * low-level `stream`/`complete` entry points (#755).
 */
export function formatMissingApiKeyError(provider: string): string {
	const base = `No API key for provider: ${provider}.`;
	const hint = formatProviderCredentialHint(provider);
	return hint ? `${base} ${hint}` : base;
}

export function stream<TApi extends Api>(
	model: Model<TApi>,
	context: Context,
	options?: OptionsForApi<TApi>,
	onStreamCreated?: () => void,
): AssistantMessageEventStream {
	assertEndpointConfiguration(options?.endpointConfiguration);
	assertCustomApiRegistryActive(options?.customApiRegistry);
	if (!hasValidatedManagedAttempt(options)) assertManagedAttempt(options);
	if (options?.fallbackManaged) {
		options = { ...options, requestMaxRetries: 0, streamMaxRetries: 0 } as OptionsForApi<TApi>;
	}
	// Canonical low-level boundary: the request budget must be a positive safe
	// integer. Provider options arrive here unvalidated (unlike `streamSimple`,
	// whose resolver already normalizes), so an unsafe value is dropped to
	// unspecified here once for every dispatch below — integer-only provider
	// fields can never receive a fractional or MAX_SAFE_INTEGER+1 budget.
	if (options?.maxTokens !== undefined && !(Number.isSafeInteger(options.maxTokens) && options.maxTokens > 0)) {
		options = { ...options, maxTokens: undefined } as OptionsForApi<TApi>;
	}
	// Check custom API registry first (extension-provided APIs like "vertex-Anthropic model-api")
	const customApiProvider = resolveCustomApi(model.api, options?.customApiRegistry);
	if (customApiProvider) {
		return customApiProvider.stream(model, context, options as StreamOptions);
	}
	if (options?.customApiRegistry !== undefined && !isBuiltInApi(model.api)) {
		throw new Error(`Unhandled API: ${model.api}`);
	}

	if (model.provider === "gitlab-duo") {
		const apiKey = options?.apiKey || getEnvApiKey(model.provider, options?.endpointConfiguration);
		if (!apiKey) {
			throw new Error(formatMissingApiKeyError(model.provider));
		}
		const adapterOptions = isProviderSafetyStopModelTrusted(model)
			? withProviderSafetyStopAdapterInvocation({ ...(options as SimpleStreamOptions | undefined), apiKey })
			: { ...(options as SimpleStreamOptions | undefined), apiKey };
		return streamFromLazyImport(
			async () => {
				const { streamGitLabDuo } = await import("./providers/gitlab-duo");
				return streamGitLabDuo(model, context, adapterOptions);
			},
			(options as StreamOptions | undefined)?.signal,
			onStreamCreated,
		);
	}

	// Vertex AI uses Application Default Credentials, not API keys
	if (model.api === "google-vertex") {
		const vertexOptions = (options || {}) as GoogleVertexOptions;
		return streamGoogleVertex(
			model as Model<"google-vertex">,
			context,
			isProviderSafetyStopModelTrusted(model)
				? withProviderSafetyStopAdapterInvocation(vertexOptions)
				: vertexOptions,
			onStreamCreated,
		);
	} else if (model.api === "bedrock-converse-stream") {
		// Bedrock doesn't have any API keys instead it sources credentials from standard AWS env variables or from given AWS profile.
		return streamBedrock(
			model as Model<"bedrock-converse-stream">,
			context,
			(options || {}) as BedrockOptions,
			onStreamCreated,
		);
	} else if (model.api === "kiro-codewhisperer-stream") {
		const kiroOptions = (options || {}) as KiroCodeWhispererOptions;
		const identitySnapshot = isProviderSafetyStopModelTrusted(model);
		let adapterKiroOptions = identitySnapshot ? withProviderSafetyStopAdapterInvocation(kiroOptions) : kiroOptions;
		// Attach validated model identity snapshot to prevent TOCTOU attacks on getters
		if (identitySnapshot) {
			const wireModelId = (model as { wireModelId?: string }).wireModelId;
			adapterKiroOptions = attachProviderSafetyStopModelIdentity(adapterKiroOptions, identitySnapshot, wireModelId);
		}
		return streamKiroCodeWhisperer(
			model as Model<"kiro-codewhisperer-stream">,
			context,
			adapterKiroOptions,
			onStreamCreated,
		);
	} else if (model.api === "devin-acp") {
		// Devin authenticates through its own CLI, so there is no GJC API key to resolve.
		return streamDevinAcp(model as Model<"devin-acp">, context, (options || {}) as DevinAcpOptions, onStreamCreated);
	} else if (model.api === "antigravity-acp") {
		// Antigravity CLI authenticates through `agy` / `agy acp --login` (or env), so no GJC key is needed.
		return streamAntigravityAcp(
			model as Model<"antigravity-acp">,
			context,
			(options || {}) as AntigravityAcpOptions,
			onStreamCreated,
		);
	}

	const apiKey =
		options?.apiKey ||
		(model.provider === "opencodex" ? "local" : getEnvApiKey(model.provider, options?.endpointConfiguration));
	if (!apiKey) {
		throw new Error(formatMissingApiKeyError(model.provider));
	}
	const providerOptions = { ...options, apiKey };
	const adapterProviderOptions = isProviderSafetyStopModelTrusted(model)
		? withProviderSafetyStopAdapterInvocation(providerOptions)
		: providerOptions;

	const api: Api = model.api;
	switch (api) {
		case "anthropic-messages": {
			const anthropicOptions = adapterProviderOptions as AnthropicOptions;
			return streamAnthropic(
				model as Model<"anthropic-messages">,
				context,
				{
					...anthropicOptions,
					isOAuth: anthropicOptions.isOAuth ?? model.isOAuth,
				},
				onStreamCreated,
			);
		}

		case "openai-completions":
			return streamOpenAICompletions(
				model as Model<"openai-completions">,
				context,
				adapterProviderOptions as any,
				onStreamCreated,
			);

		case "openai-responses":
			return streamOpenAIResponses(
				model as Model<"openai-responses">,
				context,
				adapterProviderOptions as any,
				onStreamCreated,
			);

		case "azure-openai-responses":
			return streamAzureOpenAIResponses(
				model as Model<"azure-openai-responses">,
				context,
				adapterProviderOptions as any,
				onStreamCreated,
			);

		case "openai-codex-responses":
			return streamOpenAICodexResponses(
				model as Model<"openai-codex-responses">,
				context,
				adapterProviderOptions as any,
				onStreamCreated,
			);

		case "google-generative-ai":
			return streamGoogle(model as Model<"google-generative-ai">, context, adapterProviderOptions, onStreamCreated);

		case "google-interactions":
			return streamFromLazyImport(
				async () => {
					const { streamGoogleInteractions } = await import("./providers/google-interactions");
					return streamGoogleInteractions(
						model as Model<"google-interactions">,
						context,
						adapterProviderOptions as GoogleInteractionsOptions,
					);
				},
				options?.signal,
				onStreamCreated,
			);

		case "ollama-chat":
			return streamOllama(
				model as Model<"ollama-chat">,
				context,
				adapterProviderOptions as OllamaChatOptions,
				onStreamCreated,
			);

		case "cursor-agent":
			return streamCursor(
				model as Model<"cursor-agent">,
				context,
				adapterProviderOptions as CursorOptions,
				onStreamCreated,
			);

		default:
			throw new Error(`Unhandled API: ${api}`);
	}
}

export async function complete<TApi extends Api>(
	model: Model<TApi>,
	context: Context,
	options?: OptionsForApi<TApi>,
): Promise<AssistantMessage> {
	const s = stream(model, context, options);
	for await (const _event of s) {
		// Completion callers only need the terminal message, not buffered events.
	}
	return s.result();
}

type AuthRetryFailure = {
	error: unknown;
	bufferedEvents: AssistantMessageEvent[];
	terminalEvent?: Extract<AssistantMessageEvent, { type: "error" }>;
};

function extractStatusFromAssistantError(message: AssistantMessage): number | undefined {
	if (message.errorStatus !== undefined) return message.errorStatus;
	if (!message.errorMessage) return undefined;
	return extractHttpStatusFromError({ message: message.errorMessage });
}

function createAssistantAuthError(
	message: AssistantMessage,
): Error & { status?: number; transportFailure?: TransportFailureFacts } {
	const error: Error & { status?: number; transportFailure?: TransportFailureFacts } = new Error(
		message.errorMessage ?? "Provider authentication failed",
	);
	const status = extractStatusFromAssistantError(message);
	if (status !== undefined) error.status = status;
	// Preserve the structured facts. Without this the callback receives a
	// status-only error and every downstream `auth` consumer loses the provider
	// code it needs to tell a credential problem from a plain `forbidden`.
	if (message.transportFailure) error.transportFailure = message.transportFailure;
	return error;
}

/**
 * Unwraps a nested `error.transportFailure` carrier.
 *
 * `transportFailureFacts` dereferences `value`, `value.response`, `value.error`
 * and the captured response, but NOT `value.transportFailure` — and that is the
 * shape this repository actually throws for transport errors. Reading the
 * carrier here keeps the shared extractor untouched (its ten production call
 * sites and its idempotence invariant stay as they are) while still letting the
 * auth veto below see the provider code.
 */
function carriedTransportFailure(candidate: unknown): unknown {
	if (!candidate || typeof candidate !== "object") return undefined;
	const carried = (candidate as { transportFailure?: unknown }).transportFailure;
	return carried && typeof carried === "object" ? carried : undefined;
}

/** Auth-relevant facts for a thrown error or an assistant error, carrier first. */
function authFailureFacts(candidate: unknown): unknown {
	return carriedTransportFailure(candidate) ?? candidate;
}

/**
 * Whether this failure is a credential problem worth retrying with a different
 * credential.
 *
 * Consulted by BOTH capture exits below, and it is the ONLY auth predicate they
 * use. Gating on HTTP 401 alone would contradict the classifier: a typed
 * provider code is supposed to win over the status, so `403 + invalid_api_key`
 * must be captured and `401 + forbidden` must not. A `forbidden` failure is an
 * authorization or configuration defect — handing it to `onAuthError` lets the
 * gateway and SDK consumers invalidate a perfectly healthy credential.
 */
function shouldCaptureAuthFailure(candidate: unknown, statusHint: number | undefined): boolean {
	const trigger = classifyFallbackTrigger(authFailureFacts(candidate));
	// Typed auth facts are authoritative and already encode code-over-status.
	if (trigger.class === "auth") return trigger.authDisposition !== "forbidden";
	// Nothing classifiable: keep the historical bare-401 admission.
	return statusHint === 401;
}

function emitBufferedEvents(stream: AssistantMessageEventStream, events: AssistantMessageEvent[]): void {
	for (const event of events) {
		stream.push(event);
	}
}

export function streamSimple<TApi extends Api>(
	model: Model<TApi>,
	context: Context,
	options?: SimpleStreamOptions,
): AssistantMessageEventStream {
	assertEndpointConfiguration(options?.endpointConfiguration);
	assertCustomApiRegistryActive(options?.customApiRegistry);
	assertManagedAttempt(options);
	if (options?.fallbackManaged) {
		options = {
			...options,
			requestMaxRetries: 0,
			streamMaxRetries: 0,
			onAuthError: undefined,
		};
		options = markManagedAttemptValidated(options);
	}
	const retryApiKey = options?.onAuthError
		? (options.apiKey ?? getEnvApiKey(model.provider, options?.endpointConfiguration))
		: undefined;
	if (retryApiKey) {
		const consumerAbortController = new AbortController();
		let closeActiveAttempt: (() => void) | undefined;
		const outer = new AssistantMessageEventStream(() => {
			consumerAbortController.abort();
			closeActiveAttempt?.();
		});
		const requestSignal = options?.signal
			? AbortSignal.any([options.signal, consumerAbortController.signal])
			: consumerAbortController.signal;
		const onAuthError = options!.onAuthError!;
		const runAttempt = async (
			apiKey: string,
			credentialId: number | undefined,
			captureAuthFailure: boolean,
			onStreamCreated?: () => void,
		): Promise<AuthRetryFailure | undefined> => {
			const bufferedEvents: AssistantMessageEvent[] = [];
			let emittedReplayUnsafeEvent = false;
			let admitted = false;
			const markAdmission = (): void => {
				if (admitted) return;
				admitted = true;
				onStreamCreated?.();
			};
			const flushBuffered = (): void => {
				emitBufferedEvents(outer, bufferedEvents);
				bufferedEvents.length = 0;
			};

			try {
				const inner = streamSimple(model, context, {
					...options,
					apiKey,
					credentialId,
					onAuthError: undefined,
					onStreamCreated: markAdmission,
					signal: requestSignal,
				});
				const iteration = closableIteration(inner);
				closeActiveAttempt = iteration.close;
				for await (const event of iteration.events) {
					if (iteration.isClosed()) break;
					if (!emittedReplayUnsafeEvent && event.type === "start") {
						bufferedEvents.push(event);
						continue;
					}
					if (
						!emittedReplayUnsafeEvent &&
						captureAuthFailure &&
						event.type === "error" &&
						// L0 gate, event exit. Classification decides; a typed
						// `forbidden` never becomes an auth retry.
						shouldCaptureAuthFailure(event.error, extractStatusFromAssistantError(event.error))
					) {
						return { error: createAssistantAuthError(event.error), bufferedEvents, terminalEvent: event };
					}
					flushBuffered();
					emittedReplayUnsafeEvent = true;
					outer.push(event);
					if (outer.done) return undefined;
				}
				flushBuffered();
				if (!outer.done) outer.end(await inner.result());
			} catch (error) {
				if (
					!emittedReplayUnsafeEvent &&
					captureAuthFailure &&
					// L0 gate, throw exit: same rule, carrier-aware.
					shouldCaptureAuthFailure(error, extractHttpStatusFromError(error))
				) {
					return { error, bufferedEvents };
				}
				flushBuffered();
				outer.fail(error);
			} finally {
				// A lazy import or a synchronous provider failure can happen before
				// the admission hook is reached. Release that attempt's lease in
				// the failure path without extending a successful request's lease
				// through the response lifetime.
				if (!admitted) markAdmission();
			}
			return undefined;
		};
		const emitFailure = (failure: AuthRetryFailure): void => {
			emitBufferedEvents(outer, failure.bufferedEvents);
			if (failure.terminalEvent) {
				outer.push(failure.terminalEvent);
			} else {
				outer.fail(failure.error);
			}
		};

		void (async () => {
			// The caller's credential id describes `options.apiKey` only; an env
			// fallback key is never a stored row.
			const initialCredentialId = options?.apiKey === retryApiKey ? options?.credentialId : undefined;
			const failure = await runAttempt(retryApiKey, initialCredentialId, true, options?.onStreamCreated);
			if (!failure) return;
			let nextCredential: string | AuthRetryCredential | undefined;
			try {
				nextCredential = await onAuthError(model.provider, retryApiKey, failure.error);
			} catch {
				nextCredential = undefined;
			}
			const retryCredential: AuthRetryCredential | undefined =
				typeof nextCredential === "string" ? { apiKey: nextCredential } : nextCredential;
			if (!retryCredential?.apiKey || retryCredential.apiKey === retryApiKey) {
				if (retryCredential) retryCredential.onStreamCreated?.();
				emitFailure(failure);
				return;
			}
			await runAttempt(retryCredential.apiKey, retryCredential.credentialId, false, retryCredential.onStreamCreated);
		})();
		return outer;
	}

	const credentialId = attributableCredentialId(model, options);
	if (credentialId === undefined) return dispatchStreamSimple(model, context, options);
	return streamWithCredentialAttribution(model, context, options ?? {}, credentialId);
}

/**
 * Stored credential row to record on this request's messages, if any.
 *
 * The id only describes `options.apiKey`: without that key the request falls
 * back to env/ADC credentials, and a pi-native gateway bearer authenticates to
 * the gateway rather than to the upstream account that serves the turn.
 */
function attributableCredentialId(model: Model<Api>, options: SimpleStreamOptions | undefined): number | undefined {
	const credentialId = options?.credentialId;
	if (credentialId === undefined || !options?.apiKey || model.transport === "pi-native") return undefined;
	return Number.isSafeInteger(credentialId) ? credentialId : undefined;
}

/** Best-effort: attribution must never fail a request whose message object rejects writes. */
function setCredentialId(message: AssistantMessage, credentialId: number): void {
	try {
		Reflect.set(message, "credentialId", credentialId);
	} catch {
		// Frozen or hostile provider object; leave it unattributed.
	}
}

function stampCredentialId(event: AssistantMessageEvent, credentialId: number): void {
	if (event.type === "done") setCredentialId(event.message, credentialId);
	else if (event.type === "error") {
		setCredentialId(event.error, credentialId);
		if (event.partial && event.partial !== event.error) setCredentialId(event.partial, credentialId);
	} else if ("partial" in event) setCredentialId(event.partial, credentialId);
}

/**
 * Whether a terminal message carries facts only a provider response can supply:
 * an HTTP status, or a diagnostic minted from structured provider metadata. A
 * transport exception, a local timeout, or an abort before any response has
 * none of these.
 */
function carriesProviderResponse(message: AssistantMessage): boolean {
	if (message.stopReason !== "error" && message.stopReason !== "aborted") return true;
	return (
		message.errorStatus !== undefined ||
		message.transportFailure?.status !== undefined ||
		message.providerDiagnostic !== undefined
	);
}

/**
 * Whether this event proves the provider answered the request. `start` does
 * not: providers emit it before the request is sent.
 */
function isProviderResponseEvidence(event: AssistantMessageEvent): boolean {
	if (event.type === "start") return false;
	if (event.type === "error") return carriesProviderResponse(event.error);
	return true;
}

/**
 * Dispatch one request and record its stored credential row on every message
 * the provider's response produced (partials, the terminal message, and the
 * result), so the persisted turn names the account that served it. Until the
 * provider has answered, nothing is stamped: a failure before any response
 * stays unattributed, while a response-backed error (401, 429) and anything
 * after the first streamed event keep the row.
 */
function streamWithCredentialAttribution<TApi extends Api>(
	model: Model<TApi>,
	context: Context,
	options: SimpleStreamOptions,
	credentialId: number,
): AssistantMessageEventStream {
	const consumerAbortController = new AbortController();
	const signal = options.signal
		? AbortSignal.any([options.signal, consumerAbortController.signal])
		: consumerAbortController.signal;
	const inner = dispatchStreamSimple(model, context, { ...options, signal });
	const iteration = closableIteration(inner);
	const outer = new AssistantMessageEventStream(() => {
		consumerAbortController.abort();
		iteration.close();
	});
	void (async () => {
		let responded = false;
		try {
			for await (const event of iteration.events) {
				if (iteration.isClosed()) break;
				responded ||= isProviderResponseEvidence(event);
				if (responded) stampCredentialId(event, credentialId);
				outer.push(event);
				if (outer.done) return;
			}
			if (outer.done) return;
			const result = await inner.result();
			if (responded || carriesProviderResponse(result)) setCredentialId(result, credentialId);
			outer.end(result);
		} catch (error) {
			outer.fail(error);
		}
	})();
	return outer;
}

function dispatchStreamSimple<TApi extends Api>(
	model: Model<TApi>,
	context: Context,
	options?: SimpleStreamOptions,
): AssistantMessageEventStream {
	// Pi-native transport short-circuits the per-provider dispatch entirely:
	// the gateway resolves provider + credential server-side, so we don't
	// need an `apiKey` from `getEnvApiKey` here — `options.apiKey` carries
	// the gateway bearer instead. Comes BEFORE the custom-API check so
	// extension-registered APIs can't accidentally override a configured
	// pi-native transport.
	const resolvedRequestMaxTokens = resolveDefaultRequestMaxTokens(model, options?.maxTokens);
	if (model.transport === "pi-native") {
		return streamFromLazyImport(
			async () => {
				const { streamPiNative } = await import("./providers/pi-native-client");
				return streamPiNative(model, context, { ...options, maxTokens: resolvedRequestMaxTokens });
			},
			options?.signal,
			options?.onStreamCreated,
		);
	}

	// Check custom API registry (extension-provided APIs)
	const customApiProvider = resolveCustomApi(model.api, options?.customApiRegistry);
	if (customApiProvider) {
		const events = customApiProvider.streamSimple(model, context, {
			...options,
			maxTokens: resolvedRequestMaxTokens,
		});
		if (!options?.onStreamCreated) return events;
		// The provider stream may clean up only through its own consumer-close
		// hook, so the forwarder hands an early close through to it.
		let closeEvents: (() => void) | undefined;
		const forwarded = new AssistantMessageEventStream(() => closeEvents?.());
		closeEvents = pipeAssistantStream(forwarded, events, options.signal, options.onStreamCreated);
		return forwarded;
	}
	if (options?.customApiRegistry !== undefined && !isBuiltInApi(model.api)) {
		throw new Error(`Unhandled API: ${model.api}`);
	}

	// Vertex AI uses Application Default Credentials, not API keys
	if (model.api === "google-vertex") {
		const providerOptions = mapOptionsForApi(model, options, undefined);
		const events = stream(model, context, providerOptions, options?.onStreamCreated);
		return events;
	} else if (model.api === "bedrock-converse-stream") {
		// Bedrock doesn't have any API keys instead it sources credentials from standard AWS env variables or from given AWS profile.
		const providerOptions = mapOptionsForApi(model, options, undefined);
		const events = stream(model, context, providerOptions, options?.onStreamCreated);
		return events;
	} else if (model.api === "antigravity-acp") {
		// Antigravity CLI owns its credentials (`agy`); no GJC API key is required.
		const providerOptions = mapOptionsForApi(model, options, undefined);
		const events = stream(model, context, providerOptions, options?.onStreamCreated);
		return events;
	}

	const apiKey = options?.apiKey || getEnvApiKey(model.provider, options?.endpointConfiguration);
	if (!apiKey) {
		throw new Error(formatMissingApiKeyError(model.provider));
	}
	const adapterOptions = isProviderSafetyStopModelTrusted(model)
		? withProviderSafetyStopAdapterInvocation(options ?? {})
		: options;
	const resolvedSpecialProviderMaxTokens = resolvedRequestMaxTokens;

	// GitLab Duo - wraps Anthropic/OpenAI behind GitLab AI Gateway direct access tokens
	if (model.provider === "gitlab-duo") {
		return streamFromLazyImport(
			async () => {
				const { streamGitLabDuo } = await import("./providers/gitlab-duo");
				return streamGitLabDuo(
					model,
					context,
					copyProviderSafetyStopAdapterInvocation(adapterOptions, {
						...adapterOptions,
						apiKey,
						maxTokens: resolvedSpecialProviderMaxTokens,
					}),
				);
			},
			options?.signal,
			options?.onStreamCreated,
		);
	}

	// Kimi Code - route to dedicated handler that wraps OpenAI or Anthropic API
	if (model.provider === "kimi-code") {
		return streamFromLazyImport(
			async () => {
				const { streamKimi } = await import("./providers/kimi");
				// Pass raw SimpleStreamOptions - streamKimi handles mapping internally
				return streamKimi(
					model as Model<"openai-completions">,
					context,
					copyProviderSafetyStopAdapterInvocation(adapterOptions, {
						...adapterOptions,
						apiKey,
						maxTokens: resolvedSpecialProviderMaxTokens,
						format: options?.kimiApiFormat ?? "anthropic",
					}),
				);
			},
			options?.signal,
			options?.onStreamCreated,
		);
	}

	// Synthetic - route to dedicated handler that wraps OpenAI or Anthropic API
	if (model.provider === "synthetic") {
		return streamFromLazyImport(
			async () => {
				const { streamSynthetic } = await import("./providers/synthetic");
				// Pass raw SimpleStreamOptions - streamSynthetic handles mapping internally
				return streamSynthetic(
					model as Model<"openai-completions">,
					context,
					copyProviderSafetyStopAdapterInvocation(adapterOptions, {
						...adapterOptions,
						apiKey,
						maxTokens: resolvedSpecialProviderMaxTokens,
						format: options?.syntheticApiFormat ?? "openai", // Default to OpenAI format
					}),
				);
			},
			options?.signal,
			options?.onStreamCreated,
		);
	}

	const providerOptions = mapOptionsForApi(model, options, apiKey);
	const events = stream(model, context, providerOptions, options?.onStreamCreated);
	return events;
}

export async function completeSimple<TApi extends Api>(
	model: Model<TApi>,
	context: Context,
	options?: SimpleStreamOptions,
): Promise<AssistantMessage> {
	const s = streamSimple(model, context, options);
	for await (const _event of s) {
		// Completion callers only need the terminal message, not buffered events.
	}
	return s.result();
}

const MIN_OUTPUT_TOKENS = 1024;
const DEFAULT_REQUEST_MAX_TOKENS = 32000;
export const OUTPUT_FALLBACK_BUFFER = 4000;
const ANTHROPIC_USE_INTERLEAVED_THINKING = Bun.env.PI_NO_INTERLEAVED_THINKING !== "1";

export const ANTHROPIC_THINKING: Record<Effort, number> = {
	minimal: 1024,
	low: 4096,
	medium: 8192,
	high: 16384,
	xhigh: 32768,
	max: 65536,
	persistent: 65536,
};

const BEDROCK_CLAUDE_THINKING: Record<Effort, number> = {
	minimal: 1024,
	low: 2048,
	medium: 8192,
	high: 16384,
	xhigh: 16384,
	max: 32768,
	persistent: 32768,
};

function resolveBedrockThinkingBudget(
	model: Model<"bedrock-converse-stream">,
	options?: SimpleStreamOptions,
): { budget: number; level: Effort } | null {
	if (!options?.reasoning || options.disableReasoning || !model.reasoning) return null;
	const level = requireSupportedEffort(model, options.reasoning);
	const budget = options.thinkingBudgets?.[level] ?? BEDROCK_CLAUDE_THINKING[level];
	return { budget, level };
}

export function mapAnthropicToolChoice(choice?: ToolChoice): AnthropicOptions["toolChoice"] {
	if (!choice) return undefined;
	if (typeof choice === "string") {
		if (choice === "required") return "any";
		if (choice === "auto" || choice === "none" || choice === "any") return choice;
		return undefined;
	}
	if (choice.type === "tool") {
		return choice.name ? { type: "tool", name: choice.name } : undefined;
	}
	if (choice.type === "function") {
		const name = "function" in choice ? choice.function?.name : choice.name;
		return name ? { type: "tool", name } : undefined;
	}
	return undefined;
}

function mapGoogleToolChoice(choice?: ToolChoice): GoogleOptions["toolChoice"] | GoogleVertexOptions["toolChoice"] {
	if (!choice) return undefined;
	if (typeof choice === "string") {
		if (choice === "required") return "any";
		if (choice === "auto" || choice === "none" || choice === "any") return choice;
		return undefined;
	}
	return "any";
}

function mapOpenAiToolChoice(choice?: ToolChoice): OpenAICompletionsOptions["toolChoice"] {
	if (!choice) return undefined;
	if (typeof choice === "string") {
		if (choice === "any") return "required";
		if (choice === "auto" || choice === "none" || choice === "required") return choice;
		return undefined;
	}
	if (choice.type === "tool") {
		return choice.name ? { type: "function", function: { name: choice.name } } : undefined;
	}
	if (choice.type === "function") {
		const name = "function" in choice ? choice.function?.name : choice.name;
		return name ? { type: "function", function: { name } } : undefined;
	}
	return undefined;
}

function resolveOpenAiReasoningEffort<TApi extends Api>(
	model: Model<TApi>,
	options?: SimpleStreamOptions,
): Effort | undefined {
	const reasoning = options?.reasoning;
	if (!reasoning || !model.reasoning || (model.provider === "github-copilot" && options?.disableReasoning))
		return undefined;
	return requireSupportedEffort(model, reasoning);
}

function resolveOpenAiStandardReasoningEffort<TApi extends Api>(
	model: Model<TApi>,
	options?: SimpleStreamOptions,
): StandardEffort | undefined {
	const reasoning = resolveOpenAiReasoningEffort(model, options);
	if (reasoning === Effort.Persistent) {
		throw new Error(`Persistent reasoning is not supported by ${model.provider}/${model.id}`);
	}
	return reasoning;
}

const castApi = <TApi extends Api>(api: OptionsForApi<TApi>): OptionsForApi<Api> => api as OptionsForApi<Api>;

export function resolveDefaultRequestMaxTokens<TApi extends Api>(model: Model<TApi>, requested?: number): number {
	if (requested !== undefined && Number.isSafeInteger(requested) && requested > 0) return requested;
	if (model.maxTokensSource === "configured" && Number.isSafeInteger(model.maxTokens) && model.maxTokens > 0) {
		return model.maxTokens;
	}
	return Number.isSafeInteger(model.maxTokens) && model.maxTokens > 0
		? Math.min(model.maxTokens, DEFAULT_REQUEST_MAX_TOKENS)
		: DEFAULT_REQUEST_MAX_TOKENS;
}

function mapOptionsForApi<TApi extends Api>(
	model: Model<TApi>,
	options?: SimpleStreamOptions,
	apiKey?: string,
): OptionsForApi<TApi> {
	if (
		options?.reasoning === Effort.Persistent &&
		model.api !== "openai-responses" &&
		model.api !== "openai-codex-responses"
	) {
		throw new Error(`Persistent reasoning is not supported by ${model.provider}/${model.id}`);
	}
	const base = copyProviderSafetyStopAdapterInvocation(options, {
		temperature: options?.temperature,
		topP: options?.topP,
		topK: options?.topK,
		minP: options?.minP,
		presencePenalty: options?.presencePenalty,
		repetitionPenalty: options?.repetitionPenalty,
		maxTokens: resolveDefaultRequestMaxTokens(model, options?.maxTokens),
		customApiRegistry: options?.customApiRegistry,
		endpointConfiguration: options?.endpointConfiguration,
		fetch: options?.fetch,
		signal: options?.signal,
		streamFirstEventTimeoutMs: options?.streamFirstEventTimeoutMs,
		streamIdleTimeoutMs: options?.streamIdleTimeoutMs,
		apiKey: apiKey || options?.apiKey,
		authCredentialType: options?.authCredentialType,
		fallbackManaged: options?.fallbackManaged,
		fallbackAttempt: options?.fallbackAttempt,
		cacheRetention: options?.cacheRetention ?? model.cacheRetention,
		headers: options?.headers,
		initiatorOverride: options?.initiatorOverride,
		maintenanceCall: options?.maintenanceCall,
		maxRetryDelayMs: options?.maxRetryDelayMs,
		requestMaxRetries: options?.fallbackManaged ? 0 : options?.requestMaxRetries,
		streamMaxRetries: options?.fallbackManaged ? 0 : options?.streamMaxRetries,
		metadata: options?.metadata,
		sessionId: options?.sessionId,
		providerSessionId: options?.providerSessionId,
		providerSessionState: options?.providerSessionState,
		devinAcp: options?.devinAcp,
		antigravityAcp: options?.antigravityAcp,
		onPayload: options?.onPayload,
		onPayloadObserved: options?.onPayloadObserved,
		onResponse: options?.onResponse,
		onStreamCreated: options?.onStreamCreated,
		onProviderDispatch: options?.onProviderDispatch,
		disableProviderRetries: options?.disableProviderRetries,
		onSseEvent: options?.onSseEvent,
		attemptScope: options?.attemptScope,
		execHandlers: options?.execHandlers,
		[managedAttemptValidated]: hasValidatedManagedAttempt(options),
	});

	switch (model.api) {
		case "anthropic-messages": {
			const anthropicBase = { ...base, compaction: options?.anthropicCompaction };
			const miniMaxMode = getMiniMaxThinkingMode(model);
			const miniMaxM4 = isMiniMaxM4AnthropicModel(model);
			if (miniMaxMode) {
				return castApi<"anthropic-messages">({
					...anthropicBase,
					thinkingEnabled:
						miniMaxMode === "toggle" ? !!options?.reasoning && !options?.disableReasoning : undefined,
					toolChoice: mapAnthropicToolChoice(options?.toolChoice),
					serviceTier: options?.serviceTier,
				});
			}
			// Explicitly disable thinking when reasoning is not specified or model doesn't support it
			const reasoning = miniMaxM4
				? options?.disableReasoning
					? model.thinking?.minLevel
					: (options?.reasoning ?? model.thinking?.defaultLevel ?? Effort.Max)
				: options?.disableReasoning
					? undefined
					: options?.reasoning;
			if (!reasoning || !model.reasoning) {
				return castApi<"anthropic-messages">({
					...anthropicBase,
					thinkingEnabled: false,
					toolChoice: mapAnthropicToolChoice(options?.toolChoice),
					thinkingDisplay: options?.hideThinkingSummary ? "omitted" : undefined,
					serviceTier: options?.serviceTier,
				});
			}

			let thinkingBudget = options?.thinkingBudgets?.[reasoning] ?? ANTHROPIC_THINKING[reasoning];
			if (thinkingBudget <= 0) {
				return castApi<"anthropic-messages">({
					...anthropicBase,
					thinkingEnabled: false,
					toolChoice: mapAnthropicToolChoice(options?.toolChoice),
					thinkingDisplay: options?.hideThinkingSummary ? "omitted" : undefined,
					serviceTier: options?.serviceTier,
				});
			}

			// For Opus 4.6+ and Sonnet 4.6+: use adaptive thinking with effort level
			// For older models: use budget-based thinking
			if (model.thinking?.mode === "anthropic-adaptive") {
				const effort = mapEffortToAnthropicAdaptiveEffort(model, reasoning);

				// Adaptive mode sends effort directly (no explicit budget_tokens).
				// However, the thinking consumes tokens from the overall max_tokens budget.
				// If max_tokens is capped at DEFAULT_REQUEST_MAX_TOKENS (32k),
				// high/xhigh/max reasoning consumes all 32k, leaving no output tokens.
				// Solution: when caller did not explicitly set maxTokens,
				// increase the cap to model.maxTokens to allow room for output.
				let adaptiveMaxTokens = base.maxTokens ?? model.maxTokens;
				const hasExplicitMaxTokens = Number.isSafeInteger(options?.maxTokens) && (options?.maxTokens as number) > 0;
				if (
					!hasExplicitMaxTokens &&
					adaptiveMaxTokens === DEFAULT_REQUEST_MAX_TOKENS &&
					Number.isSafeInteger(model.maxTokens) &&
					model.maxTokens > DEFAULT_REQUEST_MAX_TOKENS
				) {
					// Increase to model.maxTokens to leave room for both thinking and output
					adaptiveMaxTokens = model.maxTokens;
				}

				return castApi<"anthropic-messages">({
					...anthropicBase,
					maxTokens: adaptiveMaxTokens,
					thinkingEnabled: true,
					effort,
					toolChoice: mapAnthropicToolChoice(options?.toolChoice),
					thinkingDisplay: options?.hideThinkingSummary ? "omitted" : undefined,
					serviceTier: options?.serviceTier,
				});
			}

			if (ANTHROPIC_USE_INTERLEAVED_THINKING) {
				return castApi<"anthropic-messages">({
					...anthropicBase,
					thinkingEnabled: true,
					thinkingBudgetTokens: thinkingBudget,
					toolChoice: mapAnthropicToolChoice(options?.toolChoice),
					thinkingDisplay: options?.hideThinkingSummary ? "omitted" : undefined,
					serviceTier: options?.serviceTier,
				});
			}

			// Caller's maxTokens is the desired output; add thinking budget on top,
			// capped at the model limit. `base.maxTokens` is already resolver-sanitized,
			// so only a finite positive model cap participates (malformed metadata
			// cannot reintroduce NaN into the wire budget).
			const modelCap =
				Number.isSafeInteger(model.maxTokens) && model.maxTokens > 0 ? model.maxTokens : base.maxTokens;
			const maxTokens = Math.min((base.maxTokens || 0) + thinkingBudget, modelCap);

			// If not enough room for thinking + output, reduce thinking budget
			if (maxTokens <= thinkingBudget) {
				thinkingBudget = maxTokens - MIN_OUTPUT_TOKENS;
			}

			// If thinking budget is too low, disable thinking
			if (thinkingBudget <= 0) {
				return castApi<"anthropic-messages">({
					...anthropicBase,
					thinkingEnabled: false,
					toolChoice: mapAnthropicToolChoice(options?.toolChoice),
					thinkingDisplay: options?.hideThinkingSummary ? "omitted" : undefined,
					serviceTier: options?.serviceTier,
				});
			} else {
				return castApi<"anthropic-messages">({
					...anthropicBase,
					maxTokens,
					thinkingEnabled: true,
					thinkingBudgetTokens: thinkingBudget,
					toolChoice: mapAnthropicToolChoice(options?.toolChoice),
					thinkingDisplay: options?.hideThinkingSummary ? "omitted" : undefined,
					serviceTier: options?.serviceTier,
				});
			}
		}

		case "bedrock-converse-stream": {
			const bedrockBase: BedrockOptions = {
				...base,
				reasoning: options?.disableReasoning ? undefined : options?.reasoning,
				thinkingBudgets: options?.thinkingBudgets,
				toolChoice: mapAnthropicToolChoice(options?.toolChoice),
				thinkingDisplay: options?.hideThinkingSummary ? "omitted" : undefined,
			};
			// Adaptive mode sends effort directly, no budget_tokens — skip budget inflation.
			if (model.thinking?.mode === "anthropic-adaptive") {
				return castApi<"bedrock-converse-stream">(bedrockBase);
			}
			const budgetInfo = resolveBedrockThinkingBudget(model as Model<"bedrock-converse-stream">, options);
			if (!budgetInfo) return bedrockBase as OptionsForApi<TApi>;
			let maxTokens = bedrockBase.maxTokens ?? model.maxTokens;
			let thinkingBudgets = bedrockBase.thinkingBudgets;
			if (maxTokens <= budgetInfo.budget) {
				const desiredMaxTokens = Math.min(model.maxTokens, budgetInfo.budget + MIN_OUTPUT_TOKENS);
				if (desiredMaxTokens > maxTokens) {
					maxTokens = desiredMaxTokens;
				}
			}
			if (maxTokens <= budgetInfo.budget) {
				const adjustedBudget = Math.max(0, maxTokens - MIN_OUTPUT_TOKENS);
				thinkingBudgets = { ...(thinkingBudgets ?? {}), [budgetInfo.level]: adjustedBudget };
			}
			return castApi<"bedrock-converse-stream">({ ...bedrockBase, maxTokens, thinkingBudgets });
		}

		case "openai-completions":
			return castApi<"openai-completions">({
				...base,
				reasoning: resolveOpenAiStandardReasoningEffort(model, options),
				// Agent-level off is represented by an absent effort. MiniMax's
				// native OpenAI endpoint defaults to on, so send an explicit switch.
				disableReasoning:
					getMiniMaxThinkingMode(model) === "toggle"
						? !options?.reasoning || options?.disableReasoning
						: options?.disableReasoning,
				toolChoice: mapOpenAiToolChoice(options?.toolChoice),
				serviceTier: options?.serviceTier,
				repetitionGuard: options?.repetitionGuard,
			});

		case "openai-responses":
			return castApi<"openai-responses">({
				...base,
				reasoning: resolveOpenAiReasoningEffort(model, options),
				disableReasoning: options?.disableReasoning,
				toolChoice: mapOpenAiToolChoice(options?.toolChoice),
				serviceTier: options?.serviceTier,
				reasoningSummary: options?.hideThinkingSummary ? null : undefined,
			});

		case "azure-openai-responses":
			return castApi<"azure-openai-responses">({
				...base,
				reasoning: resolveOpenAiStandardReasoningEffort(model, options),
				toolChoice: mapOpenAiToolChoice(options?.toolChoice),
				serviceTier: options?.serviceTier,
				reasoningSummary: options?.hideThinkingSummary ? null : undefined,
			});

		case "openai-codex-responses":
			return castApi<"openai-codex-responses">({
				...base,
				reasoning: resolveOpenAiReasoningEffort(model, options),
				toolChoice: mapOpenAiToolChoice(options?.toolChoice),
				serviceTier: options?.serviceTier,
				preferWebsockets: options?.preferWebsockets,
				reasoningSummary: options?.hideThinkingSummary ? null : undefined,
			});

		case "google-generative-ai": {
			// Explicitly disable thinking when reasoning is not specified or model doesn't support it
			// This is needed because Gemini has "dynamic thinking" enabled by default
			const reasoning = options?.reasoning;
			if (!reasoning || !model.reasoning) {
				return castApi<"google-generative-ai">({
					...base,
					thinking: { enabled: false },
					toolChoice: mapGoogleToolChoice(options?.toolChoice),
				});
			}

			const googleModel = model as Model<"google-generative-ai">;
			const effort = requireSupportedEffort(googleModel, reasoning);

			// Gemini 3+ models use thinkingLevel exclusively instead of thinkingBudget.
			// https://ai.google.dev/gemini-api/docs/thinking#set-budget
			if (googleModel.thinking?.mode === "google-level") {
				return castApi<"google-generative-ai">({
					...base,
					thinking: {
						enabled: true,
						level: mapEffortToGoogleThinkingLevel(googleModel, effort),
					},
					toolChoice: mapGoogleToolChoice(options?.toolChoice),
				});
			}

			return castApi<"google-generative-ai">({
				...base,
				thinking: {
					enabled: true,
					budgetTokens: getGoogleBudget(googleModel, effort, options?.thinkingBudgets),
				},
				toolChoice: mapGoogleToolChoice(options?.toolChoice),
			});
		}

		case "google-interactions": {
			// The Interactions API takes the effort name itself as `thinking_level`; omitting it keeps the
			// model's default level.
			const reasoning = options?.reasoning;
			return castApi<"google-interactions">({
				...base,
				...(reasoning &&
					model.reasoning && {
						thinkingLevel: requireSupportedEffort(model, reasoning) as GoogleInteractionsOptions["thinkingLevel"],
					}),
				toolChoice: mapGoogleToolChoice(options?.toolChoice) as GoogleInteractionsOptions["toolChoice"],
			});
		}

		case "google-vertex": {
			// Explicitly disable thinking when reasoning is not specified or model doesn't support it
			const reasoning = options?.reasoning;
			if (!reasoning || !model.reasoning) {
				return castApi<"google-vertex">({
					...base,
					thinking: { enabled: false },
					toolChoice: mapGoogleToolChoice(options?.toolChoice),
				});
			}

			const vertexModel = model as Model<"google-vertex">;
			const effort = requireSupportedEffort(vertexModel, reasoning);
			const geminiModel = vertexModel as unknown as Model<"google-generative-ai">;

			if (geminiModel.thinking?.mode === "google-level") {
				return castApi<"google-vertex">({
					...base,
					thinking: {
						enabled: true,
						level: mapEffortToGoogleThinkingLevel(geminiModel, effort),
					},
					toolChoice: mapGoogleToolChoice(options?.toolChoice),
				});
			}

			return castApi<"google-vertex">({
				...base,
				thinking: {
					enabled: true,
					budgetTokens: getGoogleBudget(geminiModel, effort, options?.thinkingBudgets),
				},
				toolChoice: mapGoogleToolChoice(options?.toolChoice),
			});
		}

		case "ollama-chat":
			return castApi<"ollama-chat">({
				...base,
				reasoning: resolveOpenAiStandardReasoningEffort(model, options),
				toolChoice: options?.toolChoice,
			});

		case "cursor-agent": {
			const execHandlers = options?.cursorExecHandlers ?? options?.execHandlers;
			const onToolResult = options?.cursorOnToolResult ?? execHandlers?.onToolResult;
			return castApi<"cursor-agent">({
				...base,
				execHandlers,
				onToolResult,
			});
		}

		case "devin-acp":
			return castApi<"devin-acp">({
				...base,
			});

		case "antigravity-acp":
			return castApi<"antigravity-acp">({
				...base,
				reasoning: options?.disableReasoning ? undefined : options?.reasoning,
			});

		case "kiro-codewhisperer-stream":
			return castApi<"kiro-codewhisperer-stream">({
				...base,
				reasoning: options?.reasoning,
			});

		default:
			throw new Error(`Unhandled API in mapOptionsForApi: ${model.api}`);
	}
}

function getGoogleBudget(
	model: Model<"google-generative-ai">,
	effort: Effort,
	customBudgets?: ThinkingBudgets,
): number {
	requireSupportedEffort(model, effort);

	// Custom budgets take precedence if provided for this level
	if (customBudgets?.[effort] !== undefined) {
		return customBudgets[effort]!;
	}

	// See https://ai.google.dev/gemini-api/docs/thinking#set-budget
	if (model.id.includes("2.5-")) {
		switch (effort) {
			case "minimal":
				return 128;
			case "low":
				return 2048;
			case "medium":
				return 8192;
			default:
				return model.id.includes("2.5-flash") ? 24576 : 32768;
		}
	}

	// Unknown model - use dynamic
	return -1;
}
