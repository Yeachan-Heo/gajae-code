import type { EcPrivateJwk } from "./google-ai-ultra";

export type OAuthCredentials = {
	refresh: string;
	access: string;
	expires: number;
	enterpriseUrl?: string;
	projectId?: string;
	email?: string;
	accountId?: string;
	profileArn?: string;
	/**
	 * Organization the token is scoped to. One Anthropic account can belong to
	 * several organizations (e.g. a Team workspace and a personal Max plan), and one
	 * ChatGPT login can belong to several workspaces (for OpenAI Codex this is the
	 * workspace id, `chatgpt_account_id`). Each login is bound to exactly one of
	 * them, so the organization is part of the credential's identity.
	 */
	organizationId?: string;
	/** Display name of {@link organizationId}. */
	organizationName?: string;
	/** DPoP private key (EC P-256 JWK) the tokens are bound to; required to refresh (Google AI Ultra). */
	dpopKey?: EcPrivateJwk;
	/** Latest DPoP nonce issued by the token endpoint. */
	dpopNonce?: string;
};

export type OAuthProvider =
	| "kiro"
	| "google-ai-ultra"
	| "alibaba-token-plan"
	| "anthropic"
	| "bizrouter"
	| "mara"
	| "cerebras"
	| "cloudflare-ai-gateway"
	| "cursor"
	| "deepseek"
	| "deepinfra"
	| "fireworks"
	| "firepass"
	| "fugu"
	| "github-copilot"
	| "gitlab-duo"
	| "huggingface"
	| "kimi-code"
	| "kilo"
	| "kagi"
	| "litellm"
	| "lm-studio"
	| "minimax-code"
	| "minimax-code-cn"
	| "moonshot"
	| "nvidia"
	| "nanogpt"
	| "ollama"
	| "ollama-cloud"
	| "openai-codex"
	| "openai-codex-device"
	| "opencode-go"
	| "opencode-zen"
	| "commandcode-goat"
	| "opengateway"
	| "openrouter"
	| "parallel"
	| "perplexity"
	| "qianfan"
	| "qwen-portal"
	| "sglang"
	| "synthetic"
	| "tavily"
	| "together"
	| "venice"
	| "vercel-ai-gateway"
	| "vllm"
	| "xai"
	| "glm-zcode"
	| "xiaomi"
	| "xiaomi-token-plan-sgp"
	| "xiaomi-token-plan-ams"
	| "xiaomi-token-plan-cn"
	| "zenmux"
	| "opencodex"
	| "zai";

export type OAuthProviderId = OAuthProvider | (string & {});

/**
 * What a prompt asks for, so a UI can pick a masked field, an email keyboard
 * or a URL field. A prompt without a kind is treated as a secret.
 */
export type OAuthPromptKind = "secret" | "email" | "code" | "url" | "text";

export type OAuthPrompt = {
	message: string;
	placeholder?: string;
	allowEmpty?: boolean;
	kind?: OAuthPromptKind;
};

export type OAuthAuthInfo = {
	url: string;
	instructions?: string;
};

export interface OAuthProviderInfo {
	id: OAuthProviderId;
	name: string;
	available: boolean;
}

/** Per-login switches that change how the authorization code is delivered. */
export interface OAuthLoginOptions {
	/**
	 * Pair by pasting the authorization code the provider displays instead of
	 * waiting on a local loopback callback. Set when the browser completing the
	 * login has no network route back to the machine running gjc (SSH, remote
	 * container, headless host). Providers without a paste-a-code redirect
	 * ignore it.
	 */
	manualCode?: boolean;
}

export interface OAuthController {
	onAuth?(info: OAuthAuthInfo): void;
	onProgress?(message: string): void;
	onManualCodeInput?(): Promise<string>;
	onPrompt?(prompt: OAuthPrompt): Promise<string>;
	/**
	 * Called when an OAuth provider requires explicit confirmation before proceeding.
	 * Return true to confirm and proceed, false to abort the authorization.
	 */
	onConfirmWarning?(warning: { provider: string; message: string }): Promise<boolean>;
	signal?: AbortSignal;
	fetch?: typeof globalThis.fetch;
}

export interface OAuthLoginCallbacks extends OAuthController {
	onAuth: (info: OAuthAuthInfo) => void;
	onPrompt: (prompt: OAuthPrompt) => Promise<string>;
}

export interface OAuthProviderInterface {
	readonly id: OAuthProviderId;
	readonly name: string;
	readonly sourceId?: string;
	login(callbacks: OAuthLoginCallbacks): Promise<OAuthCredentials | string>;
	refreshToken?(credentials: OAuthCredentials): Promise<OAuthCredentials>;
	getApiKey?(credentials: OAuthCredentials): string;
}
