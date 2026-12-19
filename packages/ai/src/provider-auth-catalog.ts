/**
 * Provider authentication catalog: how each provider gjc supports is
 * registered. The SDK, the desktop app and the terminal read the methods here
 * instead of guessing from provider ids.
 *
 * Method facts mirror the runtime: `signIn` follows the `AuthStorage.login`
 * switch, `apiKey` is absent where a stored key is never used or is the wrong
 * credential shape, and `envVars` comes from the same map `getEnvApiKey` reads.
 */
import { listEnvApiKeyNames } from "./stream";
import { getOAuthProvider } from "./utils/oauth";
import { MODELS_ENDPOINT_KEY_VALIDATIONS } from "./utils/oauth/api-key-login";
import { validateApiKeyAgainstModelsEndpoint } from "./utils/oauth/api-key-validation";

export type ProviderCategory = "subscription" | "api-key" | "cloud" | "local" | "gateway" | "search-tool";

export interface ProviderEndpointField {
	/** "baseUrl" | "resourceName" | "accountId" | "gatewayId" */
	id: string;
	label: string;
	required: boolean;
	placeholder?: string;
	/** Environment variable the runtime already reads for this value. */
	envVar?: string;
	kind: "url" | "text";
}

export interface ProviderSignInMethod {
	/**
	 * browser: an authorization page in the browser, completed by a loopback callback, by
	 *   polling the provider (cursor), or only by pasting the code it shows (glm-zcode, which
	 *   has no loopback; see `manualCodeOnly`);
	 * device: a device code the user enters on the provider's page;
	 * key-page: a page that issues a key, then a key prompt;
	 * email-code: an email address, then a one-time code sent to it.
	 */
	kind: "browser" | "device" | "key-page" | "email-code";
	/** A pasted authorization code can stand in for the loopback callback. */
	manualCodeFallback?: boolean;
	/**
	 * No loopback callback or polling: the sign-in finishes only once the user pastes the code
	 * (or callback URL) the provider shows, at the prompt the flow raises. A client should say so
	 * rather than that the sign-in finishes on its own. Never set with `manualCodeFallback`.
	 */
	manualCodeOnly?: true;
}

export interface ProviderApiKeyMethod {
	/** False when the provider also works without any key (local servers, ADC). */
	required: boolean;
	/** A stored key is checked against the provider before it is saved. */
	validates: boolean;
	/** Environment variables the runtime reads for this provider's key, in precedence order. */
	envVars: readonly string[];
	/** Storing a key replaces this provider's signed-in accounts (keys are resolved before sign-ins). */
	replacesSignIn?: true;
}

export interface ProviderAuthMethods {
	signIn?: ProviderSignInMethod;
	/** Absent when the provider cannot use a stored key. */
	apiKey?: ProviderApiKeyMethod;
	/** Values the provider needs besides a credential. */
	endpoint?: { fields: readonly ProviderEndpointField[]; hint?: string };
	/** Credentials that come only from outside gjc (AWS profile, gcloud ADC, another CLI). */
	external?: { hint: string };
	/** Local servers that work without any credential. */
	keyless?: true;
}

export interface ProviderAuthDescriptor {
	id: string;
	displayName: string;
	category: ProviderCategory;
	methods: ProviderAuthMethods;
	docsUrl?: string;
	/** Not offered by the desktop app: a headless-only flow, or a sign-in the app has no client for. */
	desktopHidden?: true;
}

interface ProviderAuthSpec {
	name: string;
	category: ProviderCategory;
	signIn?: ProviderSignInMethod;
	/** Defaults to "required". */
	key?: "required" | "optional" | "none";
	endpoint?: ProviderAuthMethods["endpoint"];
	external?: string;
	keyless?: true;
	docsUrl?: string;
	desktopHidden?: true;
}

const browser: ProviderSignInMethod = { kind: "browser", manualCodeFallback: true };
const device: ProviderSignInMethod = { kind: "device" };
const keyPage: ProviderSignInMethod = { kind: "key-page" };

function baseUrl(placeholder: string, envVar?: string): ProviderEndpointField {
	return {
		id: "baseUrl",
		label: "Base URL",
		required: false,
		placeholder,
		kind: "url",
		...(envVar ? { envVar } : {}),
	};
}

/** A local server that works without a credential and takes an optional key. */
function local(
	name: string,
	url: ProviderEndpointField,
	options: { signIn?: ProviderSignInMethod; hint?: string } = {},
): ProviderAuthSpec {
	return {
		name,
		category: "local",
		key: "optional",
		keyless: true,
		endpoint: { fields: [url], ...(options.hint ? { hint: options.hint } : {}) },
		...(options.signIn ? { signIn: options.signIn } : {}),
	};
}

const LOOPBACK_HINT = "Only loopback addresses (127.0.0.1, localhost) are accepted.";

const SPECS: Readonly<Record<string, ProviderAuthSpec>> = {
	// Subscriptions and plans
	anthropic: {
		name: "Anthropic",
		category: "subscription",
		signIn: browser,
		docsUrl: "https://console.anthropic.com/settings/keys",
	},
	"openai-codex": { name: "ChatGPT Plus/Pro (Codex)", category: "subscription", signIn: browser, key: "none" },
	"openai-codex-device": {
		name: "ChatGPT Plus/Pro (Codex, device code)",
		category: "subscription",
		signIn: device,
		key: "none",
		desktopHidden: true,
	},
	"github-copilot": { name: "GitHub Copilot", category: "subscription", signIn: device },
	"gitlab-duo": { name: "GitLab Duo", category: "subscription", signIn: browser },
	"kimi-code": { name: "Kimi Code", category: "subscription", signIn: device },
	kiro: {
		name: "Kiro",
		category: "subscription",
		signIn: device,
		docsUrl: "https://app.kiro.dev/settings/api-keys",
	},
	cursor: { name: "Cursor", category: "subscription", signIn: { kind: "browser" } },
	// The redirect is a zcode:// address, so there is no loopback callback: pasting is the only path.
	"glm-zcode": {
		name: "GLM ZCode (unofficial)",
		category: "subscription",
		signIn: { kind: "browser", manualCodeOnly: true },
	},
	firepass: { name: "Fire Pass", category: "subscription", signIn: keyPage },
	"alibaba-token-plan": { name: "Alibaba Token Plan", category: "subscription", signIn: keyPage },
	"xiaomi-token-plan-sgp": { name: "Xiaomi Token Plan (Singapore)", category: "subscription", signIn: keyPage },
	"xiaomi-token-plan-ams": { name: "Xiaomi Token Plan (Europe)", category: "subscription", signIn: keyPage },
	"xiaomi-token-plan-cn": { name: "Xiaomi Token Plan (China)", category: "subscription", signIn: keyPage },
	"minimax-code": { name: "MiniMax Coding Plan", category: "subscription", signIn: keyPage },
	"minimax-code-cn": { name: "MiniMax Coding Plan (China)", category: "subscription", signIn: keyPage },
	zai: { name: "Z.AI GLM Coding Plan", category: "subscription", signIn: keyPage },
	"opencode-go": {
		name: "OpenCode Go",
		category: "subscription",
		signIn: keyPage,
		docsUrl: "https://opencode.ai/auth",
	},
	"opencode-zen": {
		name: "OpenCode Zen",
		category: "subscription",
		signIn: keyPage,
		docsUrl: "https://opencode.ai/auth",
	},
	"commandcode-goat": {
		name: "Command Code GOAT",
		category: "subscription",
		signIn: keyPage,
		docsUrl: "https://commandcode.ai/studio/#api-keys",
	},
	"qwen-portal": { name: "Qwen Portal", category: "subscription", signIn: keyPage },
	"jetbrains-junie": {
		name: "JetBrains AI (Junie)",
		category: "subscription",
		docsUrl: "https://junie.jetbrains.com/cli",
	},
	devin: {
		name: "Devin",
		category: "subscription",
		key: "none",
		external: "Install the Devin CLI and run `devin auth login`, then restart the app.",
		docsUrl: "https://docs.devin.ai/cli",
	},
	agy: {
		name: "Antigravity CLI (agy)",
		category: "subscription",
		key: "none",
		external:
			"Install Google Antigravity CLI (`agy`) and sign in via `agy login` (use `agy login --no-browser` over SSH / headless) or `agy acp --login`, then restart the app.",
		docsUrl: "https://antigravity.google",
	},
	// API keys
	openai: { name: "OpenAI API", category: "api-key", docsUrl: "https://platform.openai.com/api-keys" },
	google: { name: "Google Gemini API", category: "api-key", docsUrl: "https://aistudio.google.com/apikey" },
	// Google approves one OAuth client per app, and the desktop app has none of its own: its sign-in
	// could only fail there. Drop the flag once the app carries an approved client.
	"google-ai-ultra": {
		name: "Google AI Ultra",
		category: "subscription",
		signIn: browser,
		key: "none",
		desktopHidden: true,
	},
	groq: { name: "Groq", category: "api-key", docsUrl: "https://console.groq.com/keys" },
	mistral: { name: "Mistral", category: "api-key", docsUrl: "https://console.mistral.ai/api-keys" },
	minimax: { name: "MiniMax API", category: "api-key" },
	"minimax-cn": { name: "MiniMax API (China)", category: "api-key" },
	xai: { name: "xAI", category: "api-key", signIn: browser, docsUrl: "https://console.x.ai" },
	deepseek: { name: "DeepSeek", category: "api-key", signIn: keyPage },
	deepinfra: { name: "DeepInfra", category: "api-key", signIn: keyPage },
	cerebras: { name: "Cerebras", category: "api-key", signIn: keyPage },
	fireworks: { name: "Fireworks", category: "api-key", signIn: keyPage },
	fugu: { name: "Sakana Fugu", category: "api-key", signIn: keyPage },
	huggingface: { name: "Hugging Face", category: "api-key", signIn: keyPage },
	moonshot: { name: "Moonshot (Kimi API)", category: "api-key", signIn: keyPage },
	nvidia: { name: "NVIDIA", category: "api-key", signIn: keyPage },
	nanogpt: { name: "NanoGPT", category: "api-key", signIn: keyPage },
	synthetic: { name: "Synthetic", category: "api-key", signIn: keyPage },
	together: { name: "Together", category: "api-key", signIn: keyPage },
	venice: { name: "Venice", category: "api-key", signIn: keyPage },
	qianfan: { name: "Qianfan", category: "api-key", signIn: keyPage },
	xiaomi: { name: "Xiaomi MiMo", category: "api-key", signIn: keyPage },
	"ollama-cloud": { name: "Ollama Cloud", category: "api-key", signIn: keyPage },
	opencode: { name: "OpenCode", category: "api-key" },
	mara: { name: "Mara Cloud", category: "api-key", signIn: keyPage },
	// Gateways
	openrouter: {
		name: "OpenRouter",
		category: "gateway",
		signIn: keyPage,
		docsUrl: "https://openrouter.ai/keys",
	},
	kilo: { name: "Kilo Gateway", category: "gateway", signIn: device },
	"vercel-ai-gateway": { name: "Vercel AI Gateway", category: "gateway", signIn: keyPage },
	"cloudflare-ai-gateway": {
		name: "Cloudflare AI Gateway",
		category: "gateway",
		signIn: keyPage,
		endpoint: {
			fields: [
				{ id: "accountId", label: "Account ID", required: true, kind: "text" },
				{ id: "gatewayId", label: "Gateway ID", required: true, kind: "text" },
			],
		},
	},
	litellm: {
		name: "LiteLLM",
		category: "gateway",
		signIn: keyPage,
		endpoint: { fields: [baseUrl("http://localhost:4000/v1")] },
	},
	zenmux: { name: "ZenMux", category: "gateway", signIn: keyPage },
	bizrouter: { name: "BizRouter", category: "gateway", signIn: keyPage },
	opengateway: { name: "OpenGateway by Sionic AI", category: "gateway", signIn: keyPage },
	// Cloud platforms
	"amazon-bedrock": {
		name: "Amazon Bedrock",
		category: "cloud",
		key: "none",
		external:
			"Set AWS credentials (AWS_BEARER_TOKEN_BEDROCK or an AWS profile) and AWS_REGION in your shell or <agentDir>/.env, then restart the app.",
	},
	"google-vertex": {
		name: "Google Vertex AI",
		category: "cloud",
		key: "optional",
		external:
			"Or use Application Default Credentials: run `gcloud auth application-default login` and set GOOGLE_CLOUD_PROJECT and GOOGLE_CLOUD_LOCATION in your shell or <agentDir>/.env, then restart the app.",
	},
	"azure-openai": {
		name: "Azure OpenAI",
		category: "cloud",
		endpoint: {
			fields: [
				{
					id: "resourceName",
					label: "Resource name",
					required: false,
					placeholder: "my-resource",
					envVar: "AZURE_OPENAI_RESOURCE_NAME",
					kind: "text",
				},
				baseUrl("https://<resource>.openai.azure.com/openai/v1", "AZURE_OPENAI_BASE_URL"),
			],
			hint: "Advanced: set AZURE_OPENAI_API_VERSION or AZURE_OPENAI_DEPLOYMENT_NAME_MAP in <agentDir>/.env.",
		},
	},
	// Local servers
	ollama: local("Ollama", baseUrl("http://127.0.0.1:11434", "OLLAMA_BASE_URL"), { signIn: keyPage }),
	"lm-studio": local("LM Studio", baseUrl("http://127.0.0.1:1234/v1", "LM_STUDIO_BASE_URL"), { signIn: keyPage }),
	"llama.cpp": local("llama.cpp", baseUrl("http://127.0.0.1:8080", "LLAMA_CPP_BASE_URL")),
	omlx: local("oMLX", baseUrl("http://127.0.0.1:8080/v1", "OMLX_BASE_URL"), { hint: LOOPBACK_HINT }),
	"rapid-mlx": local("Rapid-MLX", baseUrl("http://localhost:8000/v1", "RAPID_MLX_BASE_URL"), {
		hint: LOOPBACK_HINT,
	}),
	// vLLM and SGLang accept no key only on loopback; their sign-in asks for one.
	vllm: {
		name: "vLLM",
		category: "local",
		signIn: keyPage,
		key: "optional",
		endpoint: { fields: [baseUrl("http://127.0.0.1:8000/v1")] },
	},
	sglang: {
		name: "SGLang",
		category: "local",
		signIn: keyPage,
		key: "optional",
		endpoint: { fields: [baseUrl("http://127.0.0.1:30000/v1")] },
	},
	opencodex: {
		name: "OpenCodex (local proxy)",
		category: "local",
		key: "none",
		external: "Start the OpenCodex local proxy; gjc detects it automatically.",
	},
	// Search tools
	kagi: { name: "Kagi", category: "search-tool", signIn: keyPage },
	tavily: { name: "Tavily", category: "search-tool", signIn: keyPage },
	parallel: { name: "Parallel", category: "search-tool", signIn: keyPage },
	// Search reads PERPLEXITY_API_KEY from the environment and the sign-in token from storage; a stored key is unused.
	perplexity: { name: "Perplexity", category: "search-tool", signIn: { kind: "email-code" }, key: "none" },
};

function toDescriptor(id: string, spec: ProviderAuthSpec): ProviderAuthDescriptor {
	const methods: ProviderAuthMethods = {};
	if (spec.signIn) methods.signIn = { ...spec.signIn };
	const key = spec.key ?? "required";
	if (key !== "none") {
		methods.apiKey = {
			required: key === "required",
			validates: Object.hasOwn(MODELS_ENDPOINT_KEY_VALIDATIONS, id),
			envVars: [...listEnvApiKeyNames(id)],
			// Only an OAuth sign-in is displaced; key-page sign-ins already store a key.
			...(spec.signIn && spec.signIn.kind !== "key-page" ? { replacesSignIn: true as const } : {}),
		};
	}
	if (spec.endpoint) methods.endpoint = spec.endpoint;
	if (spec.external) methods.external = { hint: spec.external };
	if (spec.keyless) methods.keyless = true;
	return {
		id,
		displayName: spec.name,
		category: spec.category,
		methods,
		...(spec.docsUrl ? { docsUrl: spec.docsUrl } : {}),
		...(spec.desktopHidden ? { desktopHidden: true as const } : {}),
	};
}

// Built lazily: listEnvApiKeyNames reads a module-level map in stream.ts.
let builtIn: ReadonlyMap<string, ProviderAuthDescriptor> | undefined;

function builtInDescriptors(): ReadonlyMap<string, ProviderAuthDescriptor> {
	builtIn ??= new Map(Object.entries(SPECS).map(([id, spec]) => [id, Object.freeze(toDescriptor(id, spec))]));
	return builtIn;
}

/**
 * The provider's registration methods. Extension OAuth providers get a sign-in
 * method; any other unknown id is treated as a provider that takes a key.
 */
export function getProviderAuthDescriptor(id: string): ProviderAuthDescriptor {
	const known = builtInDescriptors().get(id);
	if (known) return structuredClone(known);
	const extension = getOAuthProvider(id);
	return toDescriptor(id, {
		name: extension?.name ?? id,
		category: "api-key",
		...(extension ? { signIn: browser } : {}),
	});
}

/** Every built-in provider's registration methods, ordered by id. */
export function listProviderAuthDescriptors(): readonly ProviderAuthDescriptor[] {
	return [...builtInDescriptors().keys()].sort().map(id => getProviderAuthDescriptor(id));
}

/**
 * Check a key against the provider's models endpoint, for providers whose
 * descriptor says `apiKey.validates`. Remote failures are a {@link ProviderApiKeyCheckError};
 * a locally malformed key or a provider without a key check throws a plain error,
 * and a caller abort rethrows the signal's reason.
 */
export async function validateProviderApiKey(
	provider: string,
	apiKey: string,
	options: { signal?: AbortSignal; fetch?: typeof globalThis.fetch; timeoutMs?: number } = {},
): Promise<void> {
	if (!Object.hasOwn(MODELS_ENDPOINT_KEY_VALIDATIONS, provider)) throw new Error(`${provider} has no API key check`);
	const validation = MODELS_ENDPOINT_KEY_VALIDATIONS[provider as keyof typeof MODELS_ENDPOINT_KEY_VALIDATIONS];
	const fetchImpl = options.fetch ?? globalThis.fetch;
	// Classify from observed facts (the deadline, whether the request reached the provider,
	// the HTTP status), never from the validator's message, which can quote the response body.
	const deadline = AbortSignal.timeout(options.timeoutMs ?? 15_000);
	let status: number | undefined;
	let unreachable = false;
	let requestStarted = false;
	const observingFetch = (async (input: string | URL | Request, init?: RequestInit) => {
		// Use fetch's header conversion before entering the transport error boundary.
		// The shared validator also rejects control characters before calling us.
		new Headers(init?.headers);
		requestStarted = true;
		try {
			const response = await fetchImpl(input, init);
			status = response.status;
			return response;
		} catch (error) {
			unreachable = true;
			throw error;
		}
	}) as typeof globalThis.fetch;
	try {
		await validateApiKeyAgainstModelsEndpoint({
			provider: validation.provider,
			apiKey,
			modelsUrl: validation.modelsUrl,
			signal: options.signal ? AbortSignal.any([options.signal, deadline]) : deadline,
			fetch: observingFetch,
			// The deadline above fires first, so it is the one observed.
			timeoutMs: (options.timeoutMs ?? 15_000) + 1_000,
		});
	} catch (error) {
		if (options.signal?.aborted) throw options.signal.reason ?? error;
		if (deadline.aborted) throw new ProviderApiKeyCheckError("timeout", status);
		if (!requestStarted) throw new Error("API key contains unsupported header characters");
		if (unreachable || status === undefined) throw new ProviderApiKeyCheckError("unreachable");
		if (status === 401 || status === 403) throw new ProviderApiKeyCheckError("rejected", status);
		throw new ProviderApiKeyCheckError("bad-response", status);
	}
}

/**
 * rejected: the provider refused the key (HTTP 401 or 403);
 * unreachable: the request never got a response;
 * timeout: no complete answer before the deadline;
 * bad-response: any other status, or a body that is not a model list.
 */
export type ProviderApiKeyCheckFailure = "rejected" | "unreachable" | "timeout" | "bad-response";

const API_KEY_CHECK_TEXT: Readonly<Record<ProviderApiKeyCheckFailure, string>> = {
	rejected: "The provider rejected the API key",
	unreachable: "The provider could not be reached",
	timeout: "The API key check timed out",
	"bad-response": "The provider returned an unexpected response",
};

/** A failed key check. The message is fixed per reason and never quotes the provider's response. */
export class ProviderApiKeyCheckError extends Error {
	constructor(
		readonly reason: ProviderApiKeyCheckFailure,
		readonly status?: number,
	) {
		super(API_KEY_CHECK_TEXT[reason]);
		this.name = "ProviderApiKeyCheckError";
	}
}
