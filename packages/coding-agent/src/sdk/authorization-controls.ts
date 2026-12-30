import * as crypto from "node:crypto";
import {
	bindCredentialToOrigin,
	getOAuthProvider,
	getOAuthProviders,
	getProviderAuthDescriptor,
	listProviderAuthDescriptors,
	ProviderApiKeyCheckError,
	type ProviderAuthMethods,
	type ProviderCategory,
	resolveOAuthStorageProvider,
	validateProviderApiKey,
} from "@gajae-code/ai/core";
import type { OAuthPrompt, OAuthPromptKind } from "@gajae-code/ai/utils/oauth/types";
import type { AgentSession } from "../session/agent-session";
import type { SessionManager } from "../session/session-manager";
import {
	alignAnthropicImportCredential,
	type CredentialDiscoveryResult,
	discoverExternalCredentials,
	type ImportableCredential,
} from "../setup/credential-import";
import {
	type AuthorizationAccount,
	type AuthorizationAccountRemoved,
	AuthorizationBrokerManagedError,
	type AuthorizationImportApplied,
	type AuthorizationImportCandidate,
	applyImports,
	importCandidate,
	isImportUsable,
	listAccounts,
	removeAccount,
} from "./authorization-accounts";

import type { AuthorizationControlOperation } from "./protocol/client-control-contracts";

export type {
	AuthorizationAccount,
	AuthorizationAccountRemoved,
	AuthorizationImportApplied,
	AuthorizationImportCandidate,
	AuthorizationImportResult,
} from "./authorization-accounts";
export { AuthorizationBrokerManagedError } from "./authorization-accounts";
export {
	AUTHORIZATION_CONTROL_OPERATIONS,
	AUTHORIZATION_MUTATION_OPERATIONS,
	AUTHORIZATION_QUERY_OPERATIONS,
	type AuthorizationControlOperation,
	isAuthorizationControlOperation,
} from "./protocol/client-control-contracts";

/** Why a flow or a key store failed. Each code has one fixed text; provider exception text never crosses. */
export type AuthorizationErrorCode =
	| "invalid_key"
	| "network"
	| "timeout"
	| "provider_rejected"
	| "cancelled"
	| "unsafe_url"
	| "provider_unavailable"
	| "unknown";

export const AUTHORIZATION_ERROR_TEXT: Readonly<Record<AuthorizationErrorCode, string>> = {
	invalid_key: "The provider rejected the API key",
	network: "Could not reach the provider",
	timeout: "Authorization timed out",
	provider_rejected: "The provider declined the authorization",
	cancelled: "Authorization was cancelled",
	unsafe_url: "Provider supplied an unsafe authorization URL",
	provider_unavailable: "The provider could not check the key right now",
	unknown: "Authorization failed",
};

/**
 * Classify a sign-in failure for its fixed text. Login flows throw plain errors, so the
 * text is read here (never forwarded); `invalid_key` is kept for a pasted key the login
 * flow's own check refused, and token-exchange refusals (401/403) are `provider_rejected`.
 */
function classifyAuthorizationError(error: unknown): AuthorizationErrorCode {
	const text = error instanceof Error ? error.message : "";
	if (/timed? ?out|timeout/i.test(text)) return "timeout";
	if (/cancel|declined by user/i.test(text)) return "cancelled";
	if (/request failed|fetch failed|network|ECONN|ENOTFOUND|EAI_AGAIN|socket|unreachable/i.test(text)) return "network";
	if (/API key (?:validation failed|is required|contains)/i.test(text)) return "invalid_key";
	if (
		/denied|declined|rejected|forbidden|unauthori[sz]ed|\b40[13]\b|invalid_grant|access_denied|invalid (?:token|credential)/i.test(
			text,
		)
	)
		return "provider_rejected";
	return "unknown";
}

type AuthorizationKeyCheckCode = "invalid_key" | "network" | "timeout" | "provider_unavailable";

/** Map a typed key-check failure; the status decides, never the message. */
function keyCheckCode(error: ProviderApiKeyCheckError): AuthorizationKeyCheckCode {
	switch (error.reason) {
		case "rejected":
			return "invalid_key";
		case "unreachable":
			return "network";
		case "timeout":
			return "timeout";
		case "bad-response":
			return "provider_unavailable";
	}
}

/**
 * Whether the key check's request can carry the key: no control characters and a valid
 * `Authorization: Bearer` header value. Decided from the key, never from the check's message.
 */
function requestCanCarryKey(key: string): boolean {
	if (/[\x00-\x1f\x7f-\x9f]/u.test(key)) return false;
	try {
		new Headers({ authorization: `Bearer ${key}` });
		return true;
	} catch {
		return false;
	}
}

/** A stored key failed the provider check; the code is safe to expose on the control protocol. */
export class AuthorizationKeyRejectedError extends Error {
	constructor(readonly code: AuthorizationKeyCheckCode) {
		super(AUTHORIZATION_ERROR_TEXT[code]);
		this.name = "AuthorizationKeyRejectedError";
	}
}

const PROMPT_KINDS: ReadonlySet<string> = new Set<OAuthPromptKind>(["secret", "email", "code", "url", "text"]);
/** Answers to these prompts are credentials and are redacted from later provider text. */
const SECRET_PROMPT_KINDS: ReadonlySet<string> = new Set<OAuthPromptKind>(["secret", "code"]);
/** Device-flow providers whose instructions carry only the one-time code. */
const DEVICE_CODE_PROVIDERS: ReadonlySet<string> = new Set([
	"github-copilot",
	"kilo",
	"kimi-code",
	"kiro",
	"openai-codex-device",
]);

function boundedLabel(text: string): string {
	const safe = text.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").trim();
	return safe.length > 120 ? `${safe.slice(0, 119)}…` : safe;
}

const EXTENSION_PROMPT_LABEL = "Enter the authorization answer supplied by the provider";
const MANUAL_CODE_PROMPT = "Paste the authorization code (or full redirect URL)";

const retiredProviders = new Map([
	["google-antigravity", "Google Antigravity"],
	["google-gemini-cli", "Gemini CLI"],
]);

export interface AuthorizationProviderStatus {
	provider: string;
	displayName: string;
	category: ProviderCategory;
	/** Catalog page for key issuance or provider setup. */
	docsUrl?: string;
	/** Registration methods from the provider auth catalog. */
	methods: ProviderAuthMethods;
	/** Not offered by the desktop app: a headless-only flow, or a sign-in the app has no client for. */
	desktopHidden?: true;
	/** Enrollment calls the real AuthStorage provider login implementation. */
	canEnroll: boolean;
	/** Storing a key replaces every credential of the provider, sign-ins included (see `methods.apiKey.replacesSignIn`). */
	canStoreApiKey: boolean;
	stored: boolean;
	/** Effective auth includes this registry's overrides and this session's selector. */
	configured: boolean;
	credentialKinds: ("api_key" | "oauth")[];
	/** Session-wide recovery selectors, not initiating-client ownership or presentation. */
	flow?: {
		flowId: string;
		status: AuthorizationFlowState["status"];
		/** Cancellation/deadline presentation does not prove provider-task settlement. */
		providerSettled: boolean;
	};
}

export interface AuthorizationFlowState {
	id: string;
	provider: string;
	status: "authorizing" | "waiting" | "stored" | "cancelled" | "error";
	/** Current persistent credential presence, not a claim that cancellation rolled storage back. */
	stored: boolean;
	catalogRefreshed?: boolean;
	/** Ephemeral secure-local presentation only; never a public event or cache entry. */
	url?: string;
	/** One-time browser device challenge, never a stored access token. */
	verificationCode?: string;
	/** Built-in provider instructions shown with the URL; redacted and bounded. */
	instructions?: string;
	/** OAuth risk warning that must be explicitly confirmed before proceeding. */
	warning?: { id: string; message: string };
	prompt?: AuthorizationFlowPrompt;
	/** Latest built-in provider progress message; redacted and bounded. */
	progress?: string;
	/** Fixed text for `errorCode`. */
	error?: string;
	errorCode?: AuthorizationErrorCode;
}

export interface AuthorizationFlowPrompt {
	id: string;
	/** Built-in provider text (redacted, bounded), or a fixed label for extension providers. */
	message: string;
	placeholder?: string;
	allowEmpty: boolean;
	/** What the answer is; a prompt without a declared kind is a secret. */
	kind: OAuthPromptKind;
	/** Optional paste-a-code alternative to a browser callback that is still being awaited. */
	fallback?: true;
}

export interface AuthorizationKeyStored {
	provider: string;
	saved: true;
	catalogRefreshed: boolean;
}

export type AuthorizationControlResult =
	| AuthorizationProviderStatus[]
	| AuthorizationProviderStatus
	| AuthorizationFlowState
	| AuthorizationKeyStored
	| AuthorizationAccount[]
	| AuthorizationAccountRemoved
	| AuthorizationImportCandidate[]
	| AuthorizationImportApplied;

export interface AuthorizationControlsOptions {
	/** Trusted host lifetime, not a caller-supplied cancellation capability. */
	signal?: AbortSignal;
	deadlineMs?: number;
	joinMs?: number;
	/** Trusted host override of external credential discovery (Claude Code, Codex, Kiro CLI). */
	/** It must stop when the signal aborts (on timeout or close). */
	discoverCredentials?: (signal: AbortSignal) => Promise<CredentialDiscoveryResult>;
	/** Bound on one discovery, which may wait on a keychain dialog. Default 30 s. */
	discoverMs?: number;
}

interface AuthorizationFlow {
	state: AuthorizationFlowState;
	abort: AbortController;
	answers: string[];
	promptCount: number;
	timer?: Timer;
	task?: Promise<void>;
	pending?: { id: string; resolve: (answer: string) => void; reject: (error: Error) => void };
	warningUnsubscribe?: () => void;
	warningConfirmed?: boolean;
}

class CredentialOriginRequiredError extends Error {
	readonly code = "credential_origin_required";

	constructor() {
		super("Set a single provider address before signing in or saving an API key.");
	}
}

class AuthorizationBusyError extends Error {
	readonly code = "busy";

	constructor() {
		super("Authorization is busy");
	}
}

function requireFields(input: Record<string, unknown>, allowed: readonly string[]): void {
	if (Object.keys(input).some(key => !allowed.includes(key))) throw new Error("Invalid authorization input");
}

function requireText(input: Record<string, unknown>, field: string, maximum: number): string {
	const value = input[field];
	if (typeof value !== "string" || value.length === 0 || value.length > maximum || /[\u0000-\u001f\u007f]/.test(value))
		throw new Error("Invalid authorization input");
	return value;
}

function decodedUrl(raw: string): string {
	let decoded = raw;
	for (let depth = 0; depth < 3; depth += 1) {
		const next = decodeURIComponent(decoded);
		if (/[\u0000-\u001f\u007f]/.test(next)) throw new Error("Unsafe URL");
		if (next === decoded) return decoded;
		decoded = next;
	}
	if (/%[a-fA-F0-9]{2}/.test(decoded)) throw new Error("Unsafe URL");
	return decoded;
}

function boundedDuration(value: number | undefined, fallback: number, maximum: number): number {
	if (value === undefined) return fallback;
	if (!Number.isSafeInteger(value) || value < 1 || value > maximum) throw new Error("Invalid authorization timeout");
	return value;
}

/**
 * Trusted, exact-session service. Every operation requires an exact secure-local
 * transport capability; this class is not a transport authorization mechanism.
 * Hosts must exclude requests/results from shared events, logs and idempotency
 * caches. In particular answers and API keys must never become cache keys.
 * One task owns the slot until it actually settles, even after cancellation.
 */
export class AuthorizationControls {
	readonly #session: AgentSession;
	readonly #manager: SessionManager;
	readonly #sessionId: string;
	readonly #managerSessionId: string;
	readonly #credentialSessionId: string;
	readonly #identity: number;
	readonly #deadlineMs: number;
	readonly #joinMs: number;
	readonly #signal: AbortSignal | undefined;
	readonly #onAbort = (): void => {
		void this.close().catch(() => {});
	};
	readonly #unregister: (() => void)[] = [];
	#closed = false;
	#active: AuthorizationFlow | undefined;
	#retained: AuthorizationFlow | undefined;
	/** Key store, account removal or import; one at a time, never beside a flow. */
	#mutation: Promise<unknown> | undefined;
	readonly #discoverCredentials: (signal: AbortSignal) => Promise<CredentialDiscoveryResult>;
	/** Payloads of the latest discovery, addressed by opaque candidate id; never returned. */
	#imports = new Map<string, ImportableCredential>();
	readonly #discoverMs: number;
	/** The running discovery; held until its worker has stopped, not just until its call returned. */
	#discovery: { abort: AbortController; stopped: Promise<void> } | undefined;

	constructor(session: AgentSession, options: AuthorizationControlsOptions = {}) {
		if (session.isDisposed || options.signal?.aborted) throw new Error("Authorization service is unavailable");
		this.#discoverCredentials =
			options.discoverCredentials ??
			(signal => {
				const anthropicCredentialBaseUrl = this.#session.modelRegistry.getCredentialBaseUrl("anthropic");
				return discoverExternalCredentials({
					signal,
					...(anthropicCredentialBaseUrl !== undefined ? { anthropicCredentialBaseUrl } : {}),
				});
			});
		this.#discoverMs = boundedDuration(options.discoverMs, 30_000, 120_000);
		this.#deadlineMs = boundedDuration(options.deadlineMs, 300_000, 900_000);
		this.#joinMs = boundedDuration(options.joinMs, 1000, 10_000);
		this.#session = session;
		this.#manager = session.sessionManager;
		this.#sessionId = session.sessionId;
		this.#managerSessionId = this.#manager.getSessionId();
		this.#credentialSessionId = session.credentialSessionId;
		this.#identity = this.#manager.getSessionIdentityGeneration();
		this.#signal = options.signal;
		this.#unregister.push(session.registerToolSessionCleanup(() => this.close()));
		this.#unregister.push(session.registerToolSessionTransitionCleanup(() => this.close()));
		this.#unregister.push(session.subscribeSessionIdentityChanges(() => this.close()));
		this.#signal?.addEventListener("abort", this.#onAbort, { once: true });
	}

	#current(): boolean {
		return (
			!this.#closed &&
			!this.#signal?.aborted &&
			!this.#session.isDisposed &&
			this.#session.sessionManager === this.#manager &&
			this.#session.sessionId === this.#sessionId &&
			this.#manager.getSessionId() === this.#managerSessionId &&
			this.#session.credentialSessionId === this.#credentialSessionId &&
			this.#manager.getSessionIdentityGeneration() === this.#identity
		);
	}

	#assertCurrent(): void {
		if (this.#current()) return;
		void this.close().catch(() => {});
		throw new Error("Authorization service is no longer active");
	}

	#providerIds(): Set<string> {
		// Catalog providers count even with no models yet (a local server not running, devin).
		const ids = new Set([
			...getOAuthProviders().map(provider => provider.id),
			...listProviderAuthDescriptors().map(descriptor => descriptor.id),
			...this.#session.modelRegistry.getConfiguredProviderIds(),
		]);
		for (const model of this.#session.modelRegistry.getAll(this.#session.credentialSessionId))
			ids.add(model.provider);
		return ids;
	}

	#cleanupName(provider: string, active: Set<string>): string | undefined {
		const name = retiredProviders.get(provider);
		if (
			name &&
			!active.has(provider) &&
			this.#session.modelRegistry.authStorage.listCredentialInventory(provider).length
		)
			return name;
		return undefined;
	}

	#provider(input: Record<string, unknown>, allowCleanup = false, active = this.#providerIds()): string {
		const provider = requireText(input, "provider", 128);
		if (allowCleanup && this.#cleanupName(provider, active)) return provider;
		if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(provider) || !active.has(provider))
			throw new Error("Unknown authorization provider");
		return provider;
	}

	/**
	 * Catalog methods, plus a sign-in when an extension registers OAuth under a built-in
	 * key-only id (for example `openai`): `AuthStorage.login` then routes to the extension,
	 * so enrollment stays available as it was before the catalog.
	 */
	#methods(provider: string): ProviderAuthMethods {
		const { methods } = getProviderAuthDescriptor(provider);
		if (methods.signIn || !getOAuthProvider(provider)) return methods;
		return {
			...methods,
			signIn: { kind: "browser", manualCodeFallback: true },
			...(methods.apiKey ? { apiKey: { ...methods.apiKey, replacesSignIn: true } } : {}),
		};
	}

	#status(provider: string, cleanupName?: string): AuthorizationProviderStatus {
		const auth = this.#session.modelRegistry.authStorage;
		const credentialKinds = new Set<"api_key" | "oauth">();
		for (const row of auth.listCredentialInventory(resolveOAuthStorageProvider(provider))) {
			if (!row.disabled && (row.credentialKind === "api_key" || row.credentialKind === "oauth"))
				credentialKinds.add(row.credentialKind);
		}
		if (cleanupName)
			return {
				provider,
				displayName: cleanupName,
				category: "subscription",
				methods: {},
				canEnroll: false,
				canStoreApiKey: false,
				stored: true,
				configured: false,
				credentialKinds: [...credentialKinds].sort(),
			};
		const descriptor = getProviderAuthDescriptor(provider);
		const methods = this.#methods(provider);
		return {
			provider,
			// Extension and configured providers name themselves; keep that text a bounded single line.
			displayName:
				boundedLabel(this.#session.modelRegistry.getProviderDisplayName?.(provider) ?? descriptor.displayName) ||
				provider,
			category: descriptor.category,
			...(descriptor.docsUrl ? { docsUrl: descriptor.docsUrl } : {}),
			methods,
			...(descriptor.desktopHidden ? { desktopHidden: true as const } : {}),
			canEnroll:
				methods.signIn !== undefined &&
				getOAuthProviders().some(item => item.id === provider && item.available && item.id !== "opencodex"),
			canStoreApiKey: methods.apiKey !== undefined && provider !== "opencodex",
			stored: credentialKinds.size > 0,
			configured: auth.hasAuth(provider, this.#session.credentialSessionId, {
				owner: this.#session.modelRegistry.getAuthStorageOwner(),
				baseUrl: this.#session.modelRegistry.getCredentialBaseUrl(provider),
			}),
			credentialKinds: [...credentialKinds].sort(),
		};
	}

	async execute(
		operation: AuthorizationControlOperation,
		input: Record<string, unknown>,
	): Promise<AuthorizationControlResult> {
		this.#assertCurrent();
		try {
			switch (operation) {
				case "auth.providers.status": {
					requireFields(input, []);
					const active = this.#providerIds();
					const retired = [...retiredProviders.keys()].filter(id => this.#cleanupName(id, active));
					return [...active, ...retired]
						.filter(provider => /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(provider))
						.sort()
						.map(provider =>
							this.#status(provider, active.has(provider) ? undefined : retiredProviders.get(provider)),
						);
				}
				case "auth.status": {
					requireFields(input, ["provider"]);
					const active = this.#providerIds();
					const provider = this.#provider(input, true, active);
					const status = this.#status(provider, this.#cleanupName(provider, active));
					const flow = this.#retained;
					if (flow?.state.provider === provider) {
						status.flow = {
							flowId: flow.state.id,
							status: flow.state.status,
							providerSettled: this.#active !== flow,
						};
					}
					return status;
				}
				case "auth.start":
					requireFields(input, ["provider", "manualCode"]);
					if (input.manualCode !== undefined && typeof input.manualCode !== "boolean")
						throw new Error("Invalid authorization input");
					return this.#start(this.#provider(input), input.manualCode === true);
				case "auth.read":
					requireFields(input, ["flowId"]);
					return this.#snapshot(this.#flow(requireText(input, "flowId", 128)));
				case "auth.answer":
					requireFields(input, ["flowId", "promptId", "value"]);
					return this.#answer(input);
				case "auth.cancel": {
					requireFields(input, ["flowId"]);
					const flow = this.#flow(requireText(input, "flowId", 128));
					if (!this.#live(flow)) throw new Error("Authorization flow is no longer active");
					this.#stop(flow, "cancelled");
					return this.#snapshot(flow);
				}
				case "auth.apiKey.store":
					requireFields(input, ["provider", "key"]);
					return await this.#storeKey(this.#provider(input), requireText(input, "key", 32_000));
				case "auth.accounts.list": {
					requireFields(input, ["provider"]);
					const provider = this.#provider(input, true);
					const registry = this.#session.modelRegistry;
					return listAccounts(
						registry.authStorage,
						provider,
						registry.getProspectiveCredentialRowIds(provider, this.#session.credentialSessionId),
					);
				}
				case "auth.accounts.remove":
					requireFields(input, ["provider", "accountId"]);
					return await this.#removeAccount(this.#provider(input, true), requireText(input, "accountId", 32));
				case "auth.import.discover":
					requireFields(input, []);
					return await this.#discoverImports();
				case "auth.import.apply":
					requireFields(input, ["ids"]);
					return await this.#applyImports(input);
				default:
					throw new Error("Unknown authorization operation");
			}
		} catch (error) {
			// Reconstruct only fixed errors; never pass through dependency text or codes.
			if (error instanceof CredentialOriginRequiredError) throw new CredentialOriginRequiredError();
			if (error instanceof AuthorizationBusyError) throw new AuthorizationBusyError();
			if (error instanceof AuthorizationKeyRejectedError) throw new AuthorizationKeyRejectedError(error.code);
			if (error instanceof AuthorizationBrokerManagedError) throw new AuthorizationBrokerManagedError();
			// Neither provider/storage exception text nor request values cross this boundary.
			throw new Error("Authorization operation failed or is no longer available");
		}
	}

	#flow(id: string): AuthorizationFlow {
		if (!this.#retained || this.#retained.state.id !== id) throw new Error("Authorization flow is no longer active");
		return this.#retained;
	}

	#snapshot(flow: AuthorizationFlow): AuthorizationFlowState {
		return structuredClone(flow.state);
	}

	#live(flow: AuthorizationFlow): boolean {
		if (!this.#current()) {
			void this.close().catch(() => {});
			return false;
		}
		return (
			this.#active === flow &&
			!flow.abort.signal.aborted &&
			(flow.state.status === "authorizing" || flow.state.status === "waiting")
		);
	}

	#stop(flow: AuthorizationFlow, status: "cancelled" | "error", errorCode?: AuthorizationErrorCode): void {
		if (flow.abort.signal.aborted) return;
		clearTimeout(flow.timer);
		if (flow.state.status === "authorizing" || flow.state.status === "waiting") {
			flow.state = {
				id: flow.state.id,
				provider: flow.state.provider,
				status,
				stored: flow.state.stored,
				...(errorCode ? { error: AUTHORIZATION_ERROR_TEXT[errorCode], errorCode } : {}),
			};
		}
		flow.abort.abort();
		flow.pending?.reject(new Error("Authorization stopped"));
		flow.pending = undefined;
	}

	#safeUrl(flow: AuthorizationFlow, raw: string): string {
		if (raw.length > 8192 || /[\u0000-\u0020\u007f]/.test(raw)) throw new Error("Unsafe URL");
		const url = new URL(raw);
		if (
			url.protocol !== "https:" ||
			url.username ||
			url.password ||
			(url.hash && !/^#[a-zA-Z0-9/_-]{1,128}$/.test(url.hash))
		)
			throw new Error("Unsafe URL");
		const decoded = decodedUrl(raw);
		for (const candidate of [url, new URL(decoded)]) {
			for (const [key, value] of candidate.searchParams) {
				// These credential-looking names are literal flags in the existing providers.
				if (key === "code" && value === "true" && flow.state.provider === "anthropic") continue;
				if (key === "id_token_add_organizations" && value === "true" && flow.state.provider === "openai-codex")
					continue;
				if (/(?:token|secret|password|credential|api.?key|^code$|^authorization$)/i.test(key))
					throw new Error("Unsafe URL");
			}
		}
		if (this.#containsSecret(flow, `${raw}\n${decoded}`)) throw new Error("Unsafe URL");
		return url.href;
	}

	#secrets(flow: AuthorizationFlow): string[] {
		const secrets = [...flow.answers];
		for (const entry of Object.values(this.#session.modelRegistry.authStorage.getAll())) {
			for (const credential of Array.isArray(entry) ? entry : [entry]) {
				if (credential.type === "api_key") secrets.push(credential.key);
				else secrets.push(credential.access, credential.refresh);
			}
		}
		return secrets.filter(secret => typeof secret === "string" && secret.length > 0);
	}

	#containsSecret(flow: AuthorizationFlow, text: string): boolean {
		return this.#secrets(flow).some(secret => text.includes(secret));
	}

	/**
	 * Provider text for display: control characters removed, every known secret and
	 * flow answer replaced, then bounded. Oversized input is dropped, not truncated,
	 * so a cut can never leave part of a secret behind.
	 */
	#displayText(flow: AuthorizationFlow, text: string, maximum: number): string | undefined {
		if (typeof text !== "string" || text.length > 16_384) return undefined;
		let safe = text
			.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
			.replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, " ");
		// Answers shorter than four characters ("y", "yes") are confirmations, not secrets.
		for (const secret of this.#secrets(flow).sort((left, right) => right.length - left.length))
			if (secret.length >= 4) safe = safe.replaceAll(secret, "[redacted]");
		safe = safe.trim();
		if (!safe) return undefined;
		return safe.length > maximum ? `${safe.slice(0, maximum - 1)}…` : safe;
	}

	/** Built-in providers' prompt and progress literals are passed through; extension text never is. */
	#builtIn(provider: string): boolean {
		return (
			getOAuthProvider(provider) === undefined &&
			listProviderAuthDescriptors().some(descriptor => descriptor.id === provider)
		);
	}

	#start(provider: string, manualCode: boolean): AuthorizationFlowState {
		if (this.#active || this.#mutation) throw new AuthorizationBusyError();
		if (!this.#status(provider).canEnroll) throw new Error("Provider enrollment is unavailable");
		const baseUrl = this.#session.modelRegistry.getCredentialBaseUrl(provider, { credentialType: "oauth" });
		if (!baseUrl) throw new CredentialOriginRequiredError();
		const flow: AuthorizationFlow = {
			state: { id: crypto.randomUUID(), provider, status: "authorizing", stored: this.#status(provider).stored },
			abort: new AbortController(),
			answers: [],
			promptCount: 0,
		};
		this.#active = this.#retained = flow;
		const descriptor = getProviderAuthDescriptor(provider);
		const builtIn = this.#builtIn(provider);
		// Only a provider whose pasted code stands in for a loopback callback gets the generic paste
		// prompt (marked `fallback` unless the caller chose manual code). Others (glm-zcode, which
		// has no loopback) keep their own, more specific paste prompt.
		const manualCodeInput = this.#methods(provider).signIn?.manualCodeFallback === true;
		flow.timer = setTimeout(() => this.#stop(flow, "error", "timeout"), this.#deadlineMs);
		flow.task = Promise.resolve().then(async () => {
			try {
				if (!this.#live(flow)) return;
				// Subscribe to OAuth warnings for providers that require confirmation
				const warningUnsubscribe = this.#session.modelRegistry.authStorage.onOAuthWarning(event => {
					if (!this.#live(flow) || flow.warningConfirmed) return;
					// Emit warning and require confirmation before proceeding
					void this.#requireWarningConfirmation(flow, event);
				});
				flow.warningUnsubscribe = warningUnsubscribe;
				await this.#session.modelRegistry.authStorage.login(
					provider,
					{
						signal: flow.abort.signal,
						onAuth: info => {
							if (!this.#live(flow)) throw new Error("Authorization stopped");
							try {
								flow.state.url = this.#safeUrl(flow, info.url);
								delete flow.state.verificationCode;
								delete flow.state.instructions;
								if (DEVICE_CODE_PROVIDERS.has(provider)) {
									// Only the one-time code crosses for device flows, never other instruction text.
									const match = /^Enter code: ([A-Z0-9]{3,8}(?:-[A-Z0-9]{3,8}){0,2})$/.exec(
										info.instructions ?? "",
									);
									if (match?.[1] && !this.#containsSecret(flow, match[1])) {
										flow.state.verificationCode = match[1];
										flow.state.instructions = `Enter code: ${match[1]}`;
									}
								} else if (builtIn && info.instructions) {
									const instructions = this.#displayText(flow, info.instructions, 1000);
									if (instructions) flow.state.instructions = instructions;
								}
							} catch {
								this.#stop(flow, "error", "unsafe_url");
								throw new Error("Unsafe authorization URL");
							}
						},
						onPrompt: prompt => this.#prompt(flow, prompt, builtIn),
						...(manualCodeInput
							? {
									onManualCodeInput: () =>
										this.#prompt(flow, { message: MANUAL_CODE_PROMPT, kind: "code" }, true, !manualCode),
								}
							: {}),
						onConfirmWarning: warning => this.#confirmWarning(flow, warning),
						...(builtIn
							? {
									onProgress: (message: string) => {
										if (!this.#live(flow)) return;
										const progress = this.#displayText(flow, message, 300);
										if (progress) flow.state.progress = progress;
									},
								}
							: {}),
					},
					{ manualCode, baseUrl },
				);
				flow.state.stored = this.#status(provider).stored;
				if (!this.#live(flow)) return;
				// A keyless local server is usable without a stored credential (an empty optional answer).
				if (!flow.state.stored && !descriptor.methods.keyless)
					throw new Error("Provider did not store credentials");
				clearTimeout(flow.timer);
				flow.pending?.reject(new Error("Authorization completed"));
				flow.pending = undefined;
				flow.state = {
					id: flow.state.id,
					provider,
					status: "stored",
					stored: flow.state.stored,
					catalogRefreshed: false,
				};
				flow.state.catalogRefreshed = await this.#refreshCatalog(provider);
			} catch (error) {
				this.#stop(flow, "error", classifyAuthorizationError(error));
			} finally {
				// Clean up warning subscription
				flow.warningUnsubscribe?.();
				// Providers can persist before observing cancellation. Do not report rollback.
				try {
					flow.state.stored = this.#status(provider).stored;
				} catch {
					// Storage may already be closed during retirement.
				}
				clearTimeout(flow.timer);
				flow.pending?.reject(new Error("Authorization stopped"));
				flow.pending = undefined;
				flow.answers.length = 0;
				if (this.#active === flow) this.#active = undefined;
			}
		});
		return this.#snapshot(flow);
	}

	/**
	 * Publish one prompt. `passThrough` is set only for built-in providers, whose
	 * prompt literals are static; extension text is replaced by a fixed label.
	 * Either way the text is redacted against known secrets and answers, and bounded.
	 */
	#prompt(flow: AuthorizationFlow, prompt: OAuthPrompt, passThrough: boolean, fallback = false): Promise<string> {
		if (!this.#live(flow)) return Promise.reject(new Error("Authorization stopped"));
		if (flow.pending || flow.promptCount >= 16) {
			this.#stop(flow, "error", "unknown");
			return Promise.reject(new Error("Authorization prompt limit exceeded"));
		}
		flow.promptCount += 1;
		const waiter = Promise.withResolvers<string>();
		void waiter.promise.catch(() => {});
		const id = crypto.randomUUID();
		flow.pending = { id, resolve: waiter.resolve, reject: waiter.reject };
		flow.state.status = "waiting";
		const message = passThrough ? this.#displayText(flow, prompt.message, 500) : undefined;
		const placeholder =
			passThrough && prompt.placeholder ? this.#displayText(flow, prompt.placeholder, 120) : undefined;
		flow.state.prompt = {
			id,
			message: message ?? EXTENSION_PROMPT_LABEL,
			...(placeholder ? { placeholder } : {}),
			allowEmpty: prompt.allowEmpty === true,
			// Anything but a declared, known kind is treated as a secret.
			kind: typeof prompt.kind === "string" && PROMPT_KINDS.has(prompt.kind) ? prompt.kind : "secret",
			...(fallback ? { fallback: true as const } : {}),
		};
		return waiter.promise;
	}

	#answer(input: Record<string, unknown>): AuthorizationFlowState {
		const flow = this.#flow(requireText(input, "flowId", 128));
		const promptId = requireText(input, "promptId", 128);
		if (!this.#live(flow) || !flow.pending || flow.pending.id !== promptId)
			throw new Error("Authorization prompt is no longer active");
		const value = input.value;
		if (
			typeof value !== "string" ||
			value.length > 32_000 ||
			/[\u0000-\u001f\u007f]/.test(value) ||
			(!value && !flow.state.prompt?.allowEmpty)
		)
			throw new Error("Invalid authorization answer");
		// Only key and code answers are credentials. A GitHub Enterprise domain, an email or a
		// confirmation must stay usable in later provider URLs and text.
		if (value && SECRET_PROMPT_KINDS.has(flow.state.prompt?.kind ?? "")) flow.answers.push(value);
		const pending = flow.pending;
		flow.pending = undefined;
		// A later callback must not make an already-projected URL reveal the submitted answer.
		delete flow.state.url;
		delete flow.state.verificationCode;
		delete flow.state.instructions;
		delete flow.state.progress;
		delete flow.state.prompt;
		flow.state.status = "authorizing";
		pending.resolve(value);
		return this.#snapshot(flow);
	}

	#requireWarningConfirmation(flow: AuthorizationFlow, warning: { provider: string; message: string }): void {
		if (!this.#live(flow) || flow.warningConfirmed) return;
		// Store warning in flow state for client to see
		const id = crypto.randomUUID();
		flow.state.warning = { id, message: warning.message };
	}

	#confirmWarning(flow: AuthorizationFlow, warning: { provider: string; message: string }): Promise<boolean> {
		if (!this.#live(flow)) return Promise.reject(new Error("Authorization stopped"));
		if (flow.pending || flow.promptCount >= 16) {
			this.#stop(flow, "error", "unknown");
			return Promise.reject(new Error("Authorization prompt limit exceeded"));
		}
		flow.promptCount += 1;
		const waiter = Promise.withResolvers<boolean>();
		void waiter.promise.catch(() => {});
		const warningId = crypto.randomUUID();
		flow.pending = {
			id: warningId,
			resolve: (answer: string) => {
				// Accept explicit confirmation (yes/true/confirm/etc)
				const confirmed = /^(yes|true|confirm|y)$/i.test(answer);
				waiter.resolve(confirmed);
			},
			reject: waiter.reject,
		};
		flow.state.status = "waiting";
		flow.state.warning = {
			id: warningId,
			message: warning.message,
		};
		// Return a promise that resolves once user confirms or rejects
		return waiter.promise.then(confirmed => {
			if (confirmed) {
				flow.warningConfirmed = true;
				flow.pending = undefined;
				delete flow.state.warning;
				flow.state.status = "authorizing";
			}
			return confirmed;
		});
	}

	/**
	 * Refresh only the provider whose credentials changed. A new credential can unlock models
	 * no cache has seen yet, so fetch where uncached; scoping it to one provider keeps the
	 * authorization slot from waiting on every other provider's discovery.
	 */
	async #refreshCatalog(provider: string): Promise<boolean> {
		if (!this.#current()) return false;
		try {
			await this.#session.modelRegistry.refreshProvider(
				resolveOAuthStorageProvider(provider),
				"online-if-uncached",
				this.#session.credentialSessionId,
			);
			return this.#current();
		} catch {
			return false;
		}
	}

	async #storeKey(provider: string, key: string): Promise<AuthorizationKeyStored> {
		if (
			this.#active ||
			this.#mutation ||
			!this.#status(provider).canStoreApiKey ||
			key.startsWith("!") ||
			key.trim() !== key
		)
			throw new Error("API key storage is unavailable");
		return this.#exclusive(async (): Promise<AuthorizationKeyStored> => {
			const registry = this.#session.modelRegistry;
			const authStorage = registry.authStorage;
			if (authStorage.snapshotBacked) {
				const baseUrl = registry.getCredentialBaseUrl(provider, { credentialType: "api_key" });
				if (!baseUrl) throw new CredentialOriginRequiredError();
				const credential = bindCredentialToOrigin({ type: "api_key", key }, baseUrl);
				await this.#validateStoredKey(provider, key);
				this.#assertCurrent();
				// Replace, not add: stored keys resolve before sign-ins, so a key beside OAuth rows
				// would silently move the provider to key billing (`methods.apiKey.replacesSignIn`).
				await authStorage.set(provider, credential);
				this.#assertCurrent();
				const stored = authStorage.get(resolveOAuthStorageProvider(provider));
				if (stored?.type !== "api_key" || stored.key !== key || stored.origin !== credential.origin)
					throw new Error("API key was not stored");
				return { provider, saved: true, catalogRefreshed: await this.#refreshCatalog(provider) };
			}
			// Bind the key to the address committed in models.yml, not this process's last load.
			await registry.refreshStatic({ force: true, preserveLiveDiscovery: true });
			this.#assertCurrent();
			let stamp = registry.getLoadedModelsConfigMtime();
			let baseUrl = registry.getCredentialBaseUrl(provider, { credentialType: "api_key" });
			if (!baseUrl) throw new CredentialOriginRequiredError();
			await this.#validateStoredKey(provider, key);
			this.#assertCurrent();
			let retried = false;
			for (;;) {
				// Decide the origin and write the row in one credential write-lock turn. The endpoint
				// commit takes models.yml's lock then this one, so only stat models.yml here.
				const outcome = authStorage.underCredentialWriteLock(() => {
					this.#assertCurrent();
					if (!registry.isModelsConfigUnchanged(stamp)) return { kind: "replaced" as const };
					const lockedBaseUrl = registry.getCredentialBaseUrl(provider, { credentialType: "api_key" });
					if (!lockedBaseUrl) throw new CredentialOriginRequiredError();
					if (lockedBaseUrl !== baseUrl) return { kind: "changed" as const };
					this.#assertCurrent();
					const credential = bindCredentialToOrigin({ type: "api_key", key }, lockedBaseUrl);
					return {
						kind: "written" as const,
						credential,
						write: authStorage.set(provider, credential),
					};
				});
				if (outcome.kind === "written") {
					await outcome.write;
					this.#assertCurrent();
					const stored = authStorage.get(resolveOAuthStorageProvider(provider));
					if (stored?.type !== "api_key" || stored.key !== key || stored.origin !== outcome.credential.origin)
						throw new Error("API key was not stored");
					return { provider, saved: true, catalogRefreshed: await this.#refreshCatalog(provider) };
				}
				if (outcome.kind === "changed" || retried) throw new AuthorizationBusyError();
				retried = true;
				await registry.refreshStatic({ force: true, preserveLiveDiscovery: true });
				this.#assertCurrent();
				const reloadedBaseUrl = registry.getCredentialBaseUrl(provider, { credentialType: "api_key" });
				if (reloadedBaseUrl !== baseUrl) throw new AuthorizationBusyError();
				stamp = registry.getLoadedModelsConfigMtime();
				baseUrl = reloadedBaseUrl;
			}
		});
	}

	async #validateStoredKey(provider: string, key: string): Promise<void> {
		if (getProviderAuthDescriptor(provider).methods.apiKey?.validates) {
			try {
				await validateProviderApiKey(provider, key, { signal: this.#signal });
			} catch (error) {
				if (error instanceof ProviderApiKeyCheckError) throw new AuthorizationKeyRejectedError(keyCheckCode(error));
				// The check refuses a key no request can carry before sending anything.
				if (!requestCanCarryKey(key)) throw new AuthorizationKeyRejectedError("invalid_key");
				// Anything else (retirement aborting the check) is not a verdict on the key.
				throw new Error("API key check did not complete");
			}
		}
		// Non-validating providers still yield through the async helper; a retirement in that
		// window must abort before any credential write starts.
		this.#assertCurrent();
	}

	/** Run one credential mutation in the shared slot; the session must still be current before and after. */
	async #exclusive<T>(run: () => Promise<T>): Promise<T> {
		if (this.#active || this.#mutation) throw new AuthorizationBusyError();
		const task = Promise.resolve().then(async () => {
			this.#assertCurrent();
			const result = await run();
			this.#assertCurrent();
			return result;
		});
		this.#mutation = task;
		try {
			return await task;
		} finally {
			if (this.#mutation === task) this.#mutation = undefined;
		}
	}

	async #removeAccount(provider: string, accountId: string): Promise<AuthorizationAccountRemoved> {
		return this.#exclusive(async () => {
			await removeAccount(
				this.#session.modelRegistry.authStorage,
				this.#session.settings,
				provider,
				accountId,
				this.#session.credentialStoreIdentity,
			);
			return { provider, accountId, removed: true, catalogRefreshed: await this.#refreshCatalog(provider) };
		});
	}

	/**
	 * Reads other tools' credential stores and, on macOS, may wait on a keychain dialog: run
	 * only on an explicit request. It runs outside the mutation slot, one at a time and
	 * bounded, so a pending dialog never holds sign-in or key storage busy. On timeout or
	 * close the worker is aborted (killing `security`) and joined; the single-flight slot
	 * stays taken until the worker has actually stopped.
	 */
	async #discoverImports(): Promise<AuthorizationImportCandidate[]> {
		if (this.#discovery) throw new AuthorizationBusyError();
		const abort = new AbortController();
		const timer = setTimeout(() => abort.abort(new Error("Credential discovery timed out")), this.#discoverMs);
		const worker = Promise.resolve().then(() => this.#discoverCredentials(abort.signal));
		const stopped = worker.then(
			() => {},
			() => {},
		);
		const discovery = { abort, stopped };
		this.#discovery = discovery;
		void stopped.then(() => {
			if (this.#discovery === discovery) this.#discovery = undefined;
		});
		const aborted = Promise.withResolvers<never>();
		void aborted.promise.catch(() => {});
		const onAbort = (): void => aborted.reject(abort.signal.reason);
		abort.signal.addEventListener("abort", onAbort, { once: true });
		try {
			const discovered = await Promise.race([worker, aborted.promise]);
			this.#assertCurrent();
			const anthropicCredentialBaseUrl = this.#session.modelRegistry.getCredentialBaseUrl("anthropic");
			const alignedImportable: ImportableCredential[] = [];
			for (const credential of discovered.importable) {
				const aligned = alignAnthropicImportCredential(credential, anthropicCredentialBaseUrl);
				if (!("reason" in aligned)) alignedImportable.push(aligned);
			}
			// A key under a provider that never reads a stored key (a Codex OPENAI_API_KEY filed under
			// openai-codex) would replace its sign-ins and then go unused: it is not offered.
			const usable = alignedImportable.filter(credential => isImportUsable(credential));
			this.#imports = new Map(usable.map(credential => [crypto.randomUUID(), credential]));
			return [...this.#imports].map(([id, credential]) => importCandidate(id, credential));
		} finally {
			clearTimeout(timer);
			abort.signal.removeEventListener("abort", onAbort);
			// A timed-out (or closed) worker is joined, bounded, before reporting.
			if (abort.signal.aborted) await this.#joined([stopped]).catch(() => {});
		}
	}

	/** Wait for tasks to settle, at most the join bound. */
	async #joined(tasks: Promise<unknown>[]): Promise<void> {
		const deadline = Promise.withResolvers<void>();
		const timer = setTimeout(() => deadline.reject(new Error("Authorization provider did not stop")), this.#joinMs);
		try {
			await Promise.race([Promise.allSettled(tasks), deadline.promise]);
		} finally {
			clearTimeout(timer);
		}
	}

	async #applyImports(input: Record<string, unknown>): Promise<AuthorizationImportApplied> {
		const ids: unknown = input.ids;
		if (!Array.isArray(ids) || ids.length === 0 || ids.length > 16 || new Set(ids).size !== ids.length)
			throw new Error("Invalid authorization input");
		const selected: [string, ImportableCredential][] = [];
		for (const id of ids) {
			const credential = typeof id === "string" ? this.#imports.get(id) : undefined;
			if (!credential) throw new Error("Invalid authorization input");
			selected.push([id, credential]);
		}
		return this.#exclusive(async () => {
			const results = await applyImports(
				this.#session.modelRegistry.authStorage,
				this.#session.modelRegistry.getAuthStorageOwner(),
				selected,
			);
			for (const [id] of selected) this.#imports.delete(id);
			const changed = new Set(
				results.filter(result => result.outcome === "imported").map(result => result.provider),
			);
			let catalogRefreshed = changed.size > 0;
			for (const provider of changed) catalogRefreshed = (await this.#refreshCatalog(provider)) && catalogRefreshed;
			return { results, catalogRefreshed };
		});
	}

	async close(): Promise<void> {
		this.#closed = true;
		this.#signal?.removeEventListener("abort", this.#onAbort);
		for (const unregister of this.#unregister.splice(0)) unregister();
		const flow = this.#active;
		if (flow) this.#stop(flow, "cancelled");
		const tasks: Promise<unknown>[] = [];
		if (flow?.task) tasks.push(flow.task);
		if (this.#mutation) tasks.push(this.#mutation);
		const discovery = this.#discovery;
		if (discovery) {
			discovery.abort.abort(new Error("Authorization service closed"));
			tasks.push(discovery.stopped);
		}
		this.#imports.clear();
		if (tasks.length === 0) return;
		await this.#joined(tasks);
	}
}
