import {
	AuthBrokerOriginBindingUnsupportedError,
	type CredentialOriginTransition,
	getBundledProviders,
	getEnvApiKey,
	getOAuthProviders,
	getProviderAuthDescriptor,
	listProviderAuthDescriptors,
	type ProviderEndpointField,
	resolveOAuthStorageProvider,
} from "@gajae-code/ai/core";
import { resolveLoopbackOpenAIBaseUrl } from "@gajae-code/ai/utils/discovery/openai-compatible";
import { isDirectLoopbackHost, isLoopbackHost } from "@gajae-code/ai/utils/loopback-transport";
import { $pickCredentialEnv, $rotatingCredentialEnv } from "@gajae-code/utils/env";
import { FileLockAcquireError, isPersistentLockFailure } from "../config/file-lock";
import type { ProviderDiscoveryStatus } from "../config/model-discovery-manager";
import { resolveApiKeyConfig } from "../config/model-registry";
import { isValidProviderDisplayName } from "../config/models-config-schema";
import { isHeaderCompatibleApiKey, isHeaderCompatibleStoredApiKey } from "../config/resolve-config-value";
import type { AgentSession } from "../session/agent-session";
import type { SessionManager } from "../session/session-manager";
import {
	addApiCompatibleProvider,
	endpointOrigin,
	findProviderPreset,
	ModelsConfigChangedError,
	type ModelsConfigCommit,
	PROVIDER_PRESETS,
	type ProviderConfig,
	type ProviderDiscoveryProbeInput,
	type ProviderDiscoveryProbeResult,
	type ProviderSetupApi,
	type ProviderSetupInput,
	type ProviderSetupResult,
	ProviderSignedInError,
	probeOpenAIModelsList,
	readModelsConfigProviders,
	updateModelsConfigProvider,
} from "../setup/provider-onboarding";
import type { ProviderSetupOperation } from "./protocol/client-control-contracts";

export {
	isProviderSetupOperation,
	PROVIDER_SETUP_MUTATION_OPERATIONS,
	PROVIDER_SETUP_OPERATIONS,
	PROVIDER_SETUP_QUERY_OPERATIONS,
	type ProviderSetupOperation,
} from "./protocol/client-control-contracts";

export interface ProviderPresetSummary {
	id: string;
	name: string;
	description: string;
	compatibility: "openai" | "anthropic";
	/** Fixed endpoint, or null when `provider.preset.add` must receive `baseUrl`. */
	baseUrl: string | null;
	requiresBaseUrl: boolean;
	/** No key resolves yet (neither the preset's environment variable nor a stored key): pass `apiKey`. */
	needsKey: boolean;
	/** A key is stored for the provider; adding without `apiKey` keeps using it, a new key replaces it. */
	keyStored: boolean;
	/** models.yml provider id the preset writes. */
	provider: string;
	/** models.yml already has this provider; adding again needs `replace: true`. */
	configured: boolean;
	/**
	 * The address models.yml holds for the provider, without userinfo, query or fragment (as
	 * `provider.endpoint.get` returns it), so a client can prefill a preset that takes `baseUrl`.
	 * Null when the provider is not configured or its entry has no usable address.
	 */
	configuredBaseUrl: string | null;
}

export type ProviderEndpointSource = "models.yml" | "env" | "default";

export interface ProviderEndpointState {
	provider: string;
	/** The provider auth catalog's endpoint fields (`methods.endpoint.fields`). */
	fields: readonly ProviderEndpointField[];
	/** URLs without userinfo, query or fragment. */
	values: Record<string, string>;
	source: Record<string, ProviderEndpointSource>;
	/** Local servers only: models.yml says `auth: none`, so a stored key is not sent until `endpoint.set` runs again. */
	keyless?: boolean;
}

export interface ProviderSetupSaved {
	provider: string;
	saved: true;
	/**
	 * Where the provider's key resolves from after an add; absent for endpoint changes. "unverified":
	 * the env reference was written but the credential store could not be read or a stored key's
	 * resolution is unknown, so a stored key may outrank it.
	 */
	credential?: "stored" | "environment" | "unverified" | "unavailable";
	/** The saved endpoint does not apply: an environment endpoint takes precedence (Azure). */
	shadowedBy?: "env";
	/** The changed provider's catalog was fetched from its address and lists models. */
	catalogRefreshed: boolean;
	/** Why not, when `catalogRefreshed` is false. */
	catalogStatus?: ProviderCatalogStatus;
}

/**
 * unreachable: the address did not answer (or the service retired first); unauthenticated: no key
 * the provider accepts; empty: it answered with no models; stale: fetch failed, an earlier list is
 * shown; config_error: the saved settings do not load.
 */
export type ProviderCatalogStatus = "unreachable" | "unauthenticated" | "empty" | "stale" | "config_error";

type CatalogOutcome = { catalogRefreshed: true } | { catalogRefreshed: false; catalogStatus: ProviderCatalogStatus };

/** The config reload that follows a models.yml write, queued at its rename (see `#reloadAtCommit`). */
type CommitReload = { hold(): void; release(): void; reload(): Promise<void> };

const DISCOVERY_CATALOG_STATUS: Readonly<Record<ProviderDiscoveryStatus, ProviderCatalogStatus | undefined>> = {
	ok: undefined,
	cached: "stale",
	empty: "empty",
	unavailable: "unreachable",
	unauthenticated: "unauthenticated",
	idle: "unreachable",
};

export type ProviderSetupControlResult = ProviderPresetSummary[] | ProviderEndpointState | ProviderSetupSaved;

export type ProviderSetupErrorCode =
	| "invalid_input"
	| "already_exists"
	| "discovery_failed"
	| "signed_in_accounts"
	| "credential_required"
	| "credential_rebind_required"
	| "unsupported_endpoint"
	| "busy"
	| "settings_locked"
	| "unavailable"
	| "resource_gone"
	| "provider_setup_failed";

/** Fixed-text failure; never carries exception text, paths or request values. */
export class ProviderSetupError extends Error {
	constructor(
		readonly code: ProviderSetupErrorCode,
		message: string,
	) {
		super(message);
		this.name = "ProviderSetupError";
	}
}

function invalid(message: string): never {
	throw new ProviderSetupError("invalid_input", message);
}

const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;

function requireFields(input: Record<string, unknown>, allowed: readonly string[]): void {
	if (Object.keys(input).some(key => !allowed.includes(key))) invalid("The request has an unknown field.");
}

function text(value: unknown, maximum: number, message: string): string {
	if (typeof value !== "string" || !value || value.length > maximum || value.trim() !== value) invalid(message);
	if (CONTROL_CHARACTERS.test(value)) invalid(message);
	return value;
}

function optionalBoolean(value: unknown): boolean {
	if (value !== undefined && typeof value !== "boolean") invalid("The request has a malformed flag.");
	return value === true;
}

/**
 * The same guards as `auth.apiKey.store`: `!command` runs during discovery and non-header keys
 * fail every request. Because stored keys resolve via `resolveConfigValue` (which substitutes
 * `process.env[key]` when non-empty), also validate the resolved environment value so an
 * environment-name reference cannot smuggle a malformed key past setup.
 */
function optionalKey(value: unknown): string | undefined {
	if (value === undefined) return undefined;
	const key = text(value, 32_000, "The API key is malformed.");
	if (key.startsWith("!") || !isHeaderCompatibleApiKey(key)) invalid("The API key is malformed.");
	const envValue = Object.hasOwn(process.env, key) ? process.env[key] : undefined;
	if (envValue) {
		const trimmed = envValue.trim();
		if (!trimmed || !isHeaderCompatibleApiKey(envValue)) {
			invalid("The API key is malformed.");
		}
	}
	return key;
}

function endpointUrl(raw: string, rule: "https" | "loopback" | "https-or-loopback"): string {
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		invalid("Enter a full address, such as https://example.com/v1.");
	}
	if (url.username || url.password || (url.protocol !== "https:" && url.protocol !== "http:"))
		invalid("Enter an address that starts with http:// or https://, without a user name or password.");
	// An empty `#` or `?` is not reflected in hash/search, so check the text too.
	if (url.hash || raw.includes("#")) invalid("Remove the # part from the address.");
	// endpoint.get never returns a query, so one could not be read back or kept.
	if (url.search || raw.includes("?")) invalid("Remove the ? part from the address.");
	// The discovery transport's classifier (as onboarding uses): `localhost`, `*.localhost` and loopback
	// addresses may use plain http. oMLX and Rapid-MLX only take the addresses their runtime keeps
	// (`*.localhost` is replaced by the default there), so they use the narrower loopback check.
	const loopback = isDirectLoopbackHost(url.hostname);
	if (rule === "loopback" && !isLoopbackHost(url.hostname))
		invalid("This provider runs on this computer; use a localhost address.");
	if (rule === "https" && url.protocol !== "https:") invalid("The address must use https.");
	if (url.protocol === "http:" && !loopback) invalid("The address must use https unless it is on this computer.");
	return raw;
}

/** A URL safe to return: no userinfo, query or fragment, which can carry credentials. */
function displayUrl(raw: string | undefined): string | undefined {
	if (!raw) return undefined;
	try {
		const url = new URL(raw);
		// Empty query and fragment delimiters are not reflected in search/hash either.
		if (!url.username && !url.password && !url.search && !url.hash && !/[?#@]/.test(raw)) return raw;
		return `${url.origin}${url.pathname === "/" ? "" : url.pathname}`;
	} catch {
		return undefined;
	}
}

const TOKEN = /^[A-Za-z0-9_-]{1,128}$/;
const AZURE_RESOURCE = /^[a-z0-9][a-z0-9-]{0,62}$/i;
const AZURE_URL = /^https:\/\/([a-z0-9][a-z0-9-]{0,62})\.openai\.azure\.com\/openai\/v1\/?$/i;
const CLOUDFLARE_HOST = "gateway.ai.cloudflare.com";
const CLOUDFLARE_PATH = /^\/v1\/([A-Za-z0-9_-]{1,128})\/([A-Za-z0-9_-]{1,128})\/anthropic\/?$/;

function azureUrl(resource: string | undefined): string | undefined {
	return resource && AZURE_RESOURCE.test(resource) ? `https://${resource}.openai.azure.com/openai/v1` : undefined;
}

/** How the writer maps the catalog's endpoint fields onto models.yml; field definitions live in the catalog. */
interface EndpointSpec {
	defaultBaseUrl?: string;
	/** Trusted environment value the runtime reads for the endpoint (never a project `.env`). */
	env(): string | undefined;
	/** The runtime resolves the environment endpoint ahead of models.yml (Azure). */
	envFirst?: true;
	rule: "https" | "loopback" | "https-or-loopback";
	/** Field values to the written base URL. */
	compose(values: Record<string, string>): string;
	/** A base URL back to field values, or undefined when it does not fit the fields. */
	decompose(baseUrl: string): Record<string, string> | undefined;
	/** Entry keys the runtime needs to discover the server; keys already in the entry win. */
	entry?: ProviderConfig;
	/**
	 * A keyless local server: `auth: none` while no credential resolves and the entry declares none.
	 * Without it an explicit entry and no key discovers nothing; with it a stored key is never sent.
	 * "loopback": the runtime refuses credentialless discovery elsewhere, so a remote endpoint never gets
	 * `auth: none`. It is saved needing a key: nothing is requested there until one is stored for it.
	 */
	keyless?: "anywhere" | "loopback";
}

function baseUrlSpec(
	envVar: string,
	defaultBaseUrl: string | undefined,
	extra: Partial<EndpointSpec> = {},
): EndpointSpec {
	const rule = extra.rule ?? "https-or-loopback";
	return {
		defaultBaseUrl,
		env: () => {
			const url = $pickCredentialEnv(envVar);
			// The runtime ignores non-loopback env overrides for loopback-only providers and uses the default.
			return rule === "loopback" ? resolveLoopbackOpenAIBaseUrl(url, "") || undefined : url;
		},
		rule,
		compose: values => values.baseUrl ?? invalid("Enter the address."),
		decompose: baseUrl => ({ baseUrl }),
		...extra,
	};
}

/**
 * models.yml writer per catalog endpoint provider (keys must match the
 * catalog's providers with `methods.endpoint`): decision D3 shapes, verified
 * against the registry loader (a `providers.<id>` entry replaces implicit
 * discovery, so local servers keep their discovery block). Runtime env keys
 * and defaults stay here; the catalog's `envVar` is display metadata.
 */
const ENDPOINTS: Readonly<Record<string, EndpointSpec>> = {
	"azure-openai": {
		env: () =>
			$pickCredentialEnv("AZURE_OPENAI_BASE_URL") ?? azureUrl($pickCredentialEnv("AZURE_OPENAI_RESOURCE_NAME")),
		envFirst: true,
		rule: "https",
		compose: values => {
			if ((values.resourceName === undefined) === (values.baseUrl === undefined))
				invalid("Give either an Azure resource name or an endpoint URL.");
			return values.baseUrl ?? azureUrl(values.resourceName) ?? invalid("The Azure resource name is malformed.");
		},
		// One of the two, as `set` takes it, so a read value can be written back unchanged.
		decompose: (baseUrl): Record<string, string> => {
			const resourceName = AZURE_URL.exec(baseUrl)?.[1];
			return resourceName ? { resourceName } : { baseUrl };
		},
	},
	"cloudflare-ai-gateway": {
		env: () => $pickCredentialEnv("CLOUDFLARE_AI_GATEWAY_BASE_URL"),
		rule: "https",
		compose: ({ accountId, gatewayId }) => {
			if (accountId === undefined || gatewayId === undefined || !TOKEN.test(accountId) || !TOKEN.test(gatewayId))
				invalid("The account or gateway ID is malformed.");
			return `https://gateway.ai.cloudflare.com/v1/${accountId}/${gatewayId}/anthropic`;
		},
		decompose: baseUrl => {
			// Match the original path text: URL parsing removes dot segments, which would turn
			// an unaccepted gateway URL into field values. Fold case only in the hostname.
			const raw = /^https:\/\/([^/?#]+)(\/[^?#]*)$/i.exec(baseUrl);
			if (!raw) return undefined;
			const authority = /^([A-Za-z0-9.-]+)(?::443)?$/i.exec(raw[1]!);
			if (!authority || authority[1]!.toLowerCase() !== CLOUDFLARE_HOST) return undefined;
			const match = CLOUDFLARE_PATH.exec(raw[2]!);
			return match ? { accountId: match[1]!, gatewayId: match[2]! } : undefined;
		},
	},
	litellm: baseUrlSpec("LITELLM_BASE_URL", "http://localhost:4000/v1"),
	"lm-studio": baseUrlSpec("LM_STUDIO_BASE_URL", "http://127.0.0.1:1234/v1"),
	ollama: baseUrlSpec("OLLAMA_BASE_URL", "http://127.0.0.1:11434", {
		entry: { api: "openai-responses", discovery: { type: "ollama" } },
		keyless: "anywhere",
	}),
	"llama.cpp": baseUrlSpec("LLAMA_CPP_BASE_URL", "http://127.0.0.1:8080", {
		entry: { api: "openai-responses", discovery: { type: "llama.cpp" } },
		keyless: "anywhere",
	}),
	vllm: baseUrlSpec("VLLM_BASE_URL", "http://127.0.0.1:8000/v1", {
		entry: { api: "openai-completions", discovery: { type: "vllm" } },
		keyless: "loopback",
	}),
	sglang: baseUrlSpec("SGLANG_BASE_URL", "http://127.0.0.1:30000/v1", {
		entry: { api: "openai-completions", discovery: { type: "sglang" } },
		keyless: "loopback",
	}),
	omlx: baseUrlSpec("OMLX_BASE_URL", "http://127.0.0.1:8080/v1", { rule: "loopback" }),
	"rapid-mlx": baseUrlSpec("RAPID_MLX_BASE_URL", "http://localhost:8000/v1", { rule: "loopback" }),
};

function endpointFields(provider: string): readonly ProviderEndpointField[] {
	return getProviderAuthDescriptor(provider).methods.endpoint?.fields ?? [];
}

/** Provider ids `provider.endpoint.get/set` accept. */
export const PROVIDER_ENDPOINT_PROVIDERS: readonly string[] = Object.keys(ENDPOINTS);

const CUSTOM_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/**
 * Trusted, exact-session service for provider registration: presets, custom
 * OpenAI/Anthropic-compatible providers and endpoint settings in models.yml.
 * Like AuthorizationControls it requires secure-local transport authority,
 * never returns exception text, paths or keys, and retires with its session.
 * One mutation runs at a time.
 */
export class ProviderSetupControls {
	readonly #session: AgentSession;
	readonly #manager: SessionManager;
	readonly #sessionId: string;
	readonly #managerSessionId: string;
	readonly #credentialSessionId: string;
	readonly #identity: number;
	readonly #abort = new AbortController();
	readonly #unregister: (() => void)[] = [];
	#closed = false;
	#task: Promise<ProviderSetupSaved> | undefined;

	constructor(session: AgentSession) {
		if (session.isDisposed) throw new ProviderSetupError("unavailable", "Provider setup is unavailable.");
		this.#session = session;
		this.#manager = session.sessionManager;
		this.#sessionId = session.sessionId;
		this.#managerSessionId = this.#manager.getSessionId();
		this.#credentialSessionId = session.credentialSessionId;
		this.#identity = this.#manager.getSessionIdentityGeneration();
		this.#unregister.push(session.registerToolSessionCleanup(() => this.close()));
		this.#unregister.push(session.registerToolSessionTransitionCleanup(() => this.close()));
		this.#unregister.push(session.subscribeSessionIdentityChanges(() => this.close()));
	}

	#current(): boolean {
		return (
			!this.#closed &&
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
		throw new ProviderSetupError("resource_gone", "Provider setup is no longer active for this session.");
	}

	async execute(
		operation: ProviderSetupOperation,
		input: Record<string, unknown>,
	): Promise<ProviderSetupControlResult> {
		this.#assertCurrent();
		try {
			switch (operation) {
				case "provider.presets.list":
					requireFields(input, []);
					return await this.#presets();
				case "provider.endpoint.get":
					requireFields(input, ["provider"]);
					return await this.#endpoint(this.#endpointProvider(input.provider));
				case "provider.preset.add":
					requireFields(input, ["presetId", "apiKey", "baseUrl", "replace", "keepStoredKey"]);
					return await this.#mutate(() => this.#addPreset(input));
				case "provider.custom.add":
					requireFields(input, [
						"id",
						"displayName",
						"compatibility",
						"api",
						"baseUrl",
						"apiKey",
						"models",
						"discover",
						"replace",
						"keepStoredKey",
					]);
					return await this.#mutate(() => this.#addCustom(input));
				case "provider.endpoint.set":
					requireFields(input, ["provider", "values", "keepStoredKey"]);
					return await this.#mutate(() => this.#setEndpoint(input));
				default:
					invalid("Unknown provider setup operation.");
			}
		} catch (error) {
			// Rebuild only our fixed-text errors; dependency text, paths and values never cross.
			if (error instanceof ProviderSetupError) throw new ProviderSetupError(error.code, error.message);
			// A pre-origin-binding broker has no bind-origin route: name the required upgrade without
			// forwarding the broker's response text.
			if (error instanceof AuthBrokerOriginBindingUnsupportedError)
				throw new ProviderSetupError(
					"unavailable",
					"The credential broker must be upgraded before this provider's address can be changed. Upgrade and restart the auth broker, then try again.",
				);
			// A write the retirement signal stopped (at the lock or before the rename) is not a setup failure.
			if (!this.#current())
				throw new ProviderSetupError("resource_gone", "Provider setup is no longer active for this session.");
			if (error instanceof FileLockAcquireError) {
				if (isPersistentLockFailure(error)) {
					throw new ProviderSetupError(
						"settings_locked",
						"Model settings are locked by a process that didn't finish; retrying won't help until that lock is cleaned up.",
					);
				}
				throw new ProviderSetupError("busy", "Model settings are being saved; try again in a moment.");
			}
			throw new ProviderSetupError(
				"provider_setup_failed",
				"Provider setup failed; the provider settings were not confirmed.",
			);
		}
	}

	#modelsPath(): string {
		const modelsPath = this.#session.modelRegistry.getModelsConfigPath();
		if (!modelsPath || !/\.ya?ml$/.test(modelsPath))
			throw new ProviderSetupError("unavailable", "Provider setup needs a models.yml configuration file.");
		return modelsPath;
	}

	#storedKeyRows(provider: string): number[] {
		return this.#session.modelRegistry.authStorage
			.listCredentialInventory(resolveOAuthStorageProvider(provider))
			.filter(row => !row.disabled && row.credentialKind === "api_key")
			.map(row => row.id);
	}

	/** Any enabled stored key row, usable or not: what a host move could carry (rebind decisions). */
	#hasStoredKey(provider: string): boolean {
		return this.#storedKeyRows(provider).length > 0;
	}

	/**
	 * Whether a stored key actually yields a key now (readiness and keeping a stored key). A literal
	 * key does; a command-backed one only once it has produced a non-empty value, so a command that
	 * fails or prints nothing counts as no key. Runs every unresolved command row once; never call
	 * this while holding the models.yml lock (use {@link #storedKeyResolvedBeforeLock} there).
	 */
	async #storedKeyResolves(provider: string, baseUrl: string): Promise<boolean> {
		if (this.#storedKeyRows(provider).length === 0) return false;
		if (this.#storedKeyResolvedBeforeLock(provider, baseUrl)) return true;
		await this.#session.modelRegistry.authStorage.resolveStoredApiKeys(provider, baseUrl);
		return this.#storedKeyResolvedBeforeLock(provider, baseUrl);
	}

	/**
	 * Inside the models.yml lock, after its reload: whether a stored key row is known (from the
	 * resolution done before the lock) to yield a key. Runs no command. A row changed or added
	 * since then has no known result and counts as no key, so the decision errs toward refusing.
	 */
	#storedKeyResolvedBeforeLock(provider: string, baseUrl: string): boolean {
		const auth = this.#session.modelRegistry.authStorage;
		const storageProvider = resolveOAuthStorageProvider(provider);
		return auth.exportSnapshot().credentials.some(row => {
			if (row.provider !== storageProvider || row.credential.type !== "api_key") return false;
			if (!auth.credentialMatchesProviderOrigin(provider, row.credential, baseUrl)) return false;
			if (auth.getStoredApiKeyUsability(provider, row.id) !== true) return false;
			const rawKey = row.credential.key;
			if (rawKey.startsWith("!")) return true;
			const effective = process.env[rawKey] || rawKey;
			return effective.trim().length > 0 && isHeaderCompatibleStoredApiKey(provider, effective);
		});
	}

	/**
	 * The one rebind rule for preset.add, custom.add and endpoint.set: whether saving `baseUrl` would
	 * send a credential to another origin. The previous origin is the configured URL, else the
	 * registry's endpoint, else the endpoint default; when none is known and no credential exists
	 * nothing was bound to a host, so a first endpoint is not a move. When a credential exists but
	 * the previous endpoint cannot be resolved, fail closed. What counts as a credential:
	 * - a runtime key override (it outranks even a pasted key);
	 * - any enabled stored row, usable or not (a pasted key replaces the rows only after the models.yml
	 *   commit); on a broker any origin change, since another client's write is not ordered with this one;
	 * - the provider's env key (until a pasted key is stored, after the commit, the entry resolves it);
	 * - without a pasted key: the saved entry's own key, headers or request-transform fields
	 *   (`savedSends`, see {@link entrySendsCredential}) and the config override.
	 */
	#previousEndpointUrl(provider: string, configuredBaseUrl: string | undefined): string | undefined {
		return (
			configuredBaseUrl ??
			this.#session.modelRegistry.getProviderBaseUrl(provider) ??
			ENDPOINTS[provider]?.defaultBaseUrl
		);
	}

	#movesCredential(
		provider: string,
		previousEndpointUrl: string | undefined,
		baseUrl: string,
		savedSends: boolean,
		pastedKey: boolean,
		hasPreviousConfig: boolean,
	): boolean {
		const previous = endpointOrigin(previousEndpointUrl);
		if (previous !== undefined && previous === endpointOrigin(baseUrl)) return false;
		const auth = this.#session.modelRegistry.authStorage;
		const carriesCredential =
			auth.hasRuntimeApiKey(provider) ||
			this.#hasCredentialRow(provider) ||
			this.#brokerStore() ||
			// The provider's env key is what the new entry resolves until a pasted key is stored (after the
			// commit; for good, if the process stops in between), so it counts either way.
			Boolean(getEnvApiKey(resolveOAuthStorageProvider(provider))?.trim()) ||
			(!pastedKey && (savedSends || this.#ambientKey(provider)));
		if (!carriesCredential) return false;
		if (previous === undefined) {
			if (hasPreviousConfig) throw this.#moveRefusal();
			return false;
		}
		return true;
	}

	/** Confirming a move does not change a stored key's origin binding. */
	#moveRefusal(): ProviderSetupError {
		return new ProviderSetupError(
			"credential_rebind_required",
			this.#brokerStore()
				? "Keys from a credential broker can't be checked when a provider's address changes. Confirm that any key it has should also be used with the new address."
				: "This provider has a key for its current address. Confirm the address change. If the key is bound to the old address, save a key for the new address.",
		);
	}

	/** Any enabled credential row (a key, usable or not, or a sign-in): what a move could carry. */
	#hasCredentialRow(provider: string): boolean {
		return this.#session.modelRegistry.authStorage
			.listCredentialInventory(resolveOAuthStorageProvider(provider))
			.some(row => !row.disabled);
	}

	/**
	 * A key the provider gets from outside the credential store: a runtime override, a config override
	 * or its env key. It follows the provider to whatever address is saved.
	 */
	#ambientKey(provider: string): boolean {
		const registry = this.#session.modelRegistry;
		const auth = registry.authStorage;
		return (
			auth.hasRuntimeApiKey(provider) ||
			auth.hasConfigApiKey(provider, registry.getAuthStorageOwner()) ||
			Boolean(getEnvApiKey(resolveOAuthStorageProvider(provider))?.trim())
		);
	}

	/**
	 * Commit a models.yml write: under the credential store's write lock, so no key from any process
	 * commits between the final validation and the rename. Recheck the credential decisions, take
	 * the registry reload's place in its queue, then rename. A broker store has no such lock.
	 */
	#commitUnderCredentialLock(
		validate: () => void,
		commit: CommitReload,
		originPin?: () => { provider: string; baseUrl: string } | undefined,
	): ModelsConfigCommit {
		return rename => {
			try {
				const auth = this.#session.modelRegistry.authStorage;
				const pin = originPin?.();
				const run = (): void => {
					validate();
					commit.hold();
					rename();
				};
				if (pin) auth.underCredentialWriteLockWithOriginPin(pin.provider, pin.baseUrl, run);
				else auth.underCredentialWriteLock(run);
			} catch (error) {
				// Another writer held the credential store past its busy timeout: nothing was written.
				if ((error as { code?: unknown } | null)?.code === "SQLITE_BUSY")
					throw new ProviderSetupError("busy", "Credentials are being changed elsewhere; try again.");
				throw error;
			}
		};
	}

	/** Credentials come from a credential broker (a snapshot-backed store); see {@link #movesCredential}. */
	#brokerStore(): boolean {
		return this.#session.modelRegistry.authStorage.snapshotBacked;
	}

	/**
	 * For a query: a stored key row exists that is not already known to yield nothing (a `!command`
	 * whose last run failed or printed nothing). Runs no command; an unresolved command counts.
	 */
	#storedKeyNotKnownUnusable(provider: string, baseUrl?: string): boolean {
		const auth = this.#session.modelRegistry.authStorage;
		const activeIds = new Set(this.#storedKeyRows(provider));
		return auth
			.exportSnapshot()
			.credentials.some(
				row =>
					activeIds.has(row.id) &&
					row.credential.type === "api_key" &&
					auth.credentialMatchesProviderOrigin(provider, row.credential, baseUrl) &&
					auth.getStoredApiKeyUsability(provider, row.id) !== false,
			);
	}

	async #presets(): Promise<ProviderPresetSummary[]> {
		const configured = await readModelsConfigProviders(this.#modelsPath());
		return PROVIDER_PRESETS.map(preset => {
			const keyStored = this.#storedKeyNotKnownUnusable(
				preset.providerId,
				preset.baseUrl ?? configured[preset.providerId]?.baseUrl,
			);
			return {
				id: preset.id,
				name: preset.name,
				description: preset.description,
				compatibility: preset.compatibility,
				baseUrl: preset.baseUrl ?? null,
				requiresBaseUrl: preset.parameterized === true,
				needsKey: !$rotatingCredentialEnv(preset.apiKeyEnv)?.trim() && !keyStored,
				keyStored,
				provider: preset.providerId,
				configured: Object.hasOwn(configured, preset.providerId),
				configuredBaseUrl: Object.hasOwn(configured, preset.providerId)
					? (displayUrl(configured[preset.providerId]?.baseUrl) ?? null)
					: null,
			};
		});
	}

	#endpointProvider(value: unknown): string {
		const provider = text(value, 128, "The provider id is malformed.");
		if (!Object.hasOwn(ENDPOINTS, provider)) invalid("This provider has no endpoint settings.");
		return provider;
	}

	async #endpoint(provider: string): Promise<ProviderEndpointState> {
		const spec = ENDPOINTS[provider]!;
		const entry = (await readModelsConfigProviders(this.#modelsPath()))[provider];
		const yml = { source: "models.yml" as const, url: entry?.baseUrl };
		const env = { source: "env" as const, url: spec.env() };
		const candidates = [
			...(spec.envFirst ? [env, yml] : [yml, env]),
			{ source: "default" as const, url: spec.defaultBaseUrl },
		];
		const state: ProviderEndpointState = {
			provider,
			fields: endpointFields(provider),
			values: {},
			source: {},
			...(spec.keyless ? { keyless: entry?.auth === "none" } : {}),
		};
		for (const candidate of candidates) {
			const url = displayUrl(candidate.url);
			const values = url ? spec.decompose(url) : undefined;
			if (!values) continue;
			for (const [field, value] of Object.entries(values)) {
				state.values[field] = value;
				state.source[field] = candidate.source;
			}
			break;
		}
		return state;
	}

	async #mutate(run: () => Promise<ProviderSetupSaved>): Promise<ProviderSetupSaved> {
		if (this.#task) throw new ProviderSetupError("busy", "Another provider setup change is in progress.");
		const task = run();
		this.#task = task;
		try {
			return await task;
		} finally {
			if (this.#task === task) this.#task = undefined;
		}
	}

	/**
	 * Reload the changed config, then fetch the changed provider's catalog now. `online-if-uncached`
	 * would let a cached row from its previous endpoint, or a failed earlier probe still inside its
	 * retry backoff, stand in for the new endpoint; a fresh fetch also rewrites that shared cache row.
	 */
	async #refresh(provider: string, commit: CommitReload, needsKey = false): Promise<CatalogOutcome> {
		if (!this.#current()) return { catalogRefreshed: false, catalogStatus: "unreachable" };
		const registry = this.#session.modelRegistry;
		try {
			await commit.reload();
			// Retired while the offline reload was suspended: start no credentialed discovery for it.
			if (!this.#current()) return { catalogRefreshed: false, catalogStatus: "unreachable" };
			await registry.refreshProvider(provider, "online", this.#credentialSessionId);
		} catch {
			return { catalogRefreshed: false, catalogStatus: "unreachable" };
		}
		if (!this.#current()) return { catalogRefreshed: false, catalogStatus: "unreachable" };
		if (registry.getError()?.id === "models") return { catalogRefreshed: false, catalogStatus: "config_error" };
		// A fetch failure is recorded as discovery state, not thrown. Providers discovered through their
		// bundled descriptor keep no state: only a fetch from the configured endpoint is a refresh, as
		// bundled entries or a stale cached catalog would list models after a failed one too.
		const state = registry.getProviderDiscoveryState(provider);
		if (needsKey && state?.status === "idle") return { catalogRefreshed: false, catalogStatus: "unauthenticated" };
		const catalogStatus = state ? DISCOVERY_CATALOG_STATUS[state.status] : this.#descriptorCatalogStatus(provider);
		return catalogStatus ? { catalogRefreshed: false, catalogStatus } : { catalogRefreshed: true };
	}

	#descriptorCatalogStatus(provider: string): ProviderCatalogStatus | undefined {
		const registry = this.#session.modelRegistry;
		const listed = registry.getAll(this.#credentialSessionId).some(model => model.provider === provider);
		const discovery = registry.getDescriptorDiscoveryResult(provider);
		// No descriptor: nothing is fetched, and the provider's own models are its catalog.
		if (!discovery) return listed ? undefined : "empty";
		// `empty` only after a response that listed no usable model.
		if (discovery.fetched) return discovery.modelCount > 0 && listed ? undefined : "empty";
		return listed ? "stale" : "unreachable";
	}

	/**
	 * The reload of a models.yml write. `hold()`, right before the rename, takes its place in the
	 * registry's catalog queue; it runs after `release()`, once the write is done. A provider refresh
	 * started in between (a key stored meanwhile) then waits for it and resolves the committed endpoint,
	 * not the one the registry still holds.
	 */
	#reloadAtCommit(): CommitReload {
		const registry = this.#session.modelRegistry;
		const written = Promise.withResolvers<void>();
		let queued: Promise<void> | undefined;
		return {
			hold: () => {
				if (queued) return;
				// Publication is cancellation-independent because hold() runs immediately before the rename:
				// once queued, the write is durable. Passing the retirement signal would reject the reload
				// after the rename and latch the saved-model commit as failed, blocking dispatch admission.
				queued = registry.refresh("offline", this.#credentialSessionId, written.promise);
				queued.catch(() => undefined);
			},
			release: () => written.resolve(),
			reload: () => queued ?? registry.refresh("offline", this.#credentialSessionId),
		};
	}

	/** An extension owns this id; its own registration decides the provider, so models.yml must not compete. */
	#refuseExtensionProvider(provider: string): void {
		if (this.#session.modelRegistry.isRuntimeRegisteredProvider(provider))
			invalid("An extension provides this provider; change it in the extension.");
	}

	/**
	 * Report where an add's key resolves from, without running key commands. A literal or kept-stored
	 * add uses the store; an env-backed add checks stored rows against the pre-lock resolution so a
	 * `!command` that yields nothing reports `"environment"`, while an unreadable store or an
	 * unresolved row reports `"unverified"`.
	 */
	#reportedCredential(
		provider: string,
		baseUrl: string,
		result: Pick<
			ProviderSetupResult,
			"credentialSource" | "storedCredentialShadow" | "storedCredentialShadowUnverified"
		>,
		keptStoredKey: boolean,
	): "stored" | "environment" | "unverified" | "unavailable" {
		if (result.credentialSource === "literal") {
			if (!keptStoredKey) return "stored";
			// A kept legacy row was pinned to the previous endpoint on a confirmed move; report the
			// credential as unavailable when no kept row can serve the new endpoint.
			const auth = this.#session.modelRegistry.authStorage;
			const activeIds = new Set(this.#storedKeyRows(provider));
			const rows = auth
				.exportSnapshot()
				.credentials.filter(row => activeIds.has(row.id) && row.credential.type === "api_key");
			const atEndpoint = rows.filter(row => auth.credentialMatchesProviderOrigin(provider, row.credential, baseUrl));
			if (atEndpoint.some(row => auth.getStoredApiKeyUsability(provider, row.id) === true)) return "stored";
			if (atEndpoint.some(row => auth.getStoredApiKeyUsability(provider, row.id) === undefined)) return "unverified";
			return "unavailable";
		}
		if (result.storedCredentialShadowUnverified) return "unverified";
		if (!result.storedCredentialShadow) return "environment";
		const auth = this.#session.modelRegistry.authStorage;
		const activeIds = new Set(this.#storedKeyRows(provider));
		const rows = auth
			.exportSnapshot()
			.credentials.filter(row => activeIds.has(row.id) && row.credential.type === "api_key");
		const atEndpoint = rows.filter(row => auth.credentialMatchesProviderOrigin(provider, row.credential, baseUrl));
		if (atEndpoint.some(row => auth.getStoredApiKeyUsability(provider, row.id) === true)) return "stored";
		if (
			rows.length < result.storedCredentialShadow.storedApiKeys ||
			atEndpoint.some(row => auth.getStoredApiKeyUsability(provider, row.id) === undefined)
		)
			return "unverified";
		return "environment";
	}

	async #add(
		provider: string,
		replace: boolean,
		baseUrl: string,
		setup: ProviderSetupInput,
		moveConfirmed: boolean,
	): Promise<ProviderSetupSaved> {
		this.#refuseExtensionProvider(provider);
		const modelsPath = this.#modelsPath();
		const existing = (await readModelsConfigProviders(modelsPath))[provider];
		if (!replace && existing !== undefined)
			throw new ProviderSetupError(
				"already_exists",
				"This provider is already set up. Replace it to change its settings.",
			);
		// Storing a key replaces every row of the provider; onboarding refuses that over sign-in rows (D1).
		// This early check gives a fast answer; the credential store decides atomically at the write.
		const signedIn = () =>
			new ProviderSetupError(
				"signed_in_accounts",
				"This provider has signed-in accounts; remove them before saving a key here.",
			);
		// A broker can't store a key only when no sign-in exists (another client's sign-in is not ordered
		// with the write), so a pasted key is refused there before anything is written.
		if (setup.apiKey !== undefined && this.#brokerStore())
			throw new ProviderSetupError(
				"unavailable",
				"Keys can't be saved here while credentials come from a credential broker.",
			);
		const rows = this.#session.modelRegistry.authStorage.listCredentialInventory(
			resolveOAuthStorageProvider(provider),
		);
		// Active rows only, as the store's own check: a disabled sign-in does not block a key.
		if (setup.apiKey !== undefined && rows.some(row => !row.disabled && row.credentialKind !== "api_key"))
			throw signedIn();
		this.#assertCurrent();
		let refuseMove: (() => void) | undefined;
		let originPin: { provider: string; baseUrl: string } | undefined;
		let replacementOriginBaseUrl: string | undefined;
		const commit = this.#reloadAtCommit();
		const result = await addApiCompatibleProvider({
			...setup,
			modelsPath,
			force: replace,
			authStorage: this.#session.modelRegistry.authStorage,
			discoverySignal: this.#abort.signal,
			probeDiscovery: probeModels,
			resolveReplacementOriginBaseUrl: () => replacementOriginBaseUrl,
			// The pasted key is refused, atomically at the credential store, if a sign-in appeared meanwhile.
			refuseOverSignIn: true,
			// An add at another origin than the provider's current one could send its credentials to the new
			// host (#movesCredential). Decided inside this add's models.yml lock, after a reload.
			beforeCommit: async current => {
				// A broker store answers from a fresh snapshot, so a key another client already stored is seen.
				await this.#session.modelRegistry.authStorage.reloadFresh();
				// The kept key is checked against persisted state here, not the pre-lock read.
				// Resolved before the lock; here only re-check, never run a key command under the lock.
				if (setup.keepStoredKey && !this.#storedKeyResolvedBeforeLock(provider, baseUrl))
					invalid("This preset needs an API key.");
				const replaced = current.providers?.[provider];
				// A keyless preset saves its env reference, which then sends that variable's key.
				const carriedEnv =
					setup.apiKey === undefined && setup.preset ? findProviderPreset(setup.preset)?.apiKeyEnv : undefined;
				const savedSends = carriedEnv !== undefined && envKeyResolves(carriedEnv);
				const priorEndpoint = this.#previousEndpointUrl(provider, replaced?.baseUrl);
				replacementOriginBaseUrl = priorEndpoint;
				refuseMove = () => {
					const moves = this.#movesCredential(
						provider,
						priorEndpoint,
						baseUrl,
						savedSends,
						setup.apiKey !== undefined,
						replaced !== undefined,
					);
					if (!moveConfirmed && moves) throw this.#moveRefusal();
				};
				refuseMove();
				const priorOrigin = endpointOrigin(priorEndpoint);
				if (priorOrigin !== undefined && priorOrigin !== endpointOrigin(baseUrl))
					originPin = { provider, baseUrl: priorEndpoint! };
			},
			// Again at the rename, under the credential store's write lock (its rows are read directly), so
			// no key stored after the decision above can move with the provider.
			commit: this.#commitUnderCredentialLock(
				() => refuseMove?.(),
				commit,
				() => originPin,
			),
		})
			.catch((error: unknown) => {
				// A sign-in committed after the early check: the key write was refused and models.yml restored.
				if (error instanceof ProviderSignedInError) throw signedIn();
				throw settingsChangedAsBusy(error);
			})
			.finally(commit.release);
		const catalog = await this.#refresh(result.providerId, commit);
		return {
			provider: result.providerId,
			saved: true,
			credential: this.#reportedCredential(
				result.providerId,
				baseUrl,
				result,
				setup.keepStoredKey === true && setup.apiKey === undefined,
			),
			...catalog,
		};
	}

	async #addPreset(input: Record<string, unknown>): Promise<ProviderSetupSaved> {
		const preset = findProviderPreset(text(input.presetId, 128, "The preset id is malformed."));
		if (!preset) invalid("Unknown provider preset.");
		const apiKey = optionalKey(input.apiKey);
		const baseUrl =
			input.baseUrl === undefined
				? undefined
				: endpointUrl(text(input.baseUrl, 2048, "The URL is malformed."), "https-or-loopback");
		if (preset.parameterized && !baseUrl) invalid("This preset needs your server's address.");
		if (!preset.parameterized && baseUrl) invalid("This preset uses a fixed address.");
		// Without a new key, keys already stored for the provider keep being used, untouched.
		const effectiveBaseUrl = baseUrl ?? preset.baseUrl ?? invalid("This preset needs your server's address.");
		const keepStoredKey = !apiKey && (await this.#storedKeyResolves(preset.providerId, effectiveBaseUrl));
		if (!apiKey && !keepStoredKey) {
			const envKey = $rotatingCredentialEnv(preset.apiKeyEnv);
			if (!envKey?.trim()) invalid("This preset needs an API key.");
			if (!isHeaderCompatibleApiKey(envKey)) invalid("The API key is malformed.");
		}
		return this.#add(
			preset.providerId,
			optionalBoolean(input.replace),
			effectiveBaseUrl,
			{ preset: preset.id, apiKey, keepStoredKey, baseUrl },
			optionalBoolean(input.keepStoredKey),
		);
	}

	async #addCustom(input: Record<string, unknown>): Promise<ProviderSetupSaved> {
		const id = text(input.id, 64, "The provider id is malformed.");
		if (!CUSTOM_ID.test(id))
			invalid("The provider id may use lowercase letters, digits, dots, dashes and underscores.");
		let displayName: string | undefined;
		if (input.displayName !== undefined) {
			if (typeof input.displayName !== "string" || !isValidProviderDisplayName(input.displayName)) {
				invalid("The provider display name is malformed.");
			}
			displayName = input.displayName;
		}
		this.#refuseExtensionProvider(id);
		const configured = await readModelsConfigProviders(this.#modelsPath());
		if (
			getBundledProviders().some(known => known === id) ||
			getOAuthProviders().some(known => known.id === id) ||
			listProviderAuthDescriptors().some(known => known.id === id) ||
			PROVIDER_PRESETS.some(preset => preset.providerId === id) ||
			// Bundled and discovered providers; a custom provider this models.yml already declares may be
			// replaced unless an extension owns the id (refused above, configured or not).
			(!Object.hasOwn(configured, id) &&
				(this.#session.modelRegistry.isKnownProvider(id) ||
					this.#session.modelRegistry.getAll().some(model => model.provider === id)))
		)
			invalid("Choose an id that is not a built-in provider.");
		const compatibility = input.compatibility;
		if (compatibility !== "openai" && compatibility !== "anthropic")
			invalid("Choose OpenAI- or Anthropic-compatible.");
		// OpenAI-compatible servers speak Responses or Chat Completions; the first is the CLI's default.
		const apis: readonly ProviderSetupApi[] =
			compatibility === "openai" ? ["openai-responses", "openai-completions"] : ["anthropic-messages"];
		const api =
			apis.find(candidate => candidate === (input.api ?? apis[0])) ??
			invalid("Choose an API this kind of provider supports.");
		const baseUrl = endpointUrl(text(input.baseUrl, 2048, "The URL is malformed."), "https-or-loopback");
		const apiKey = optionalKey(input.apiKey) ?? invalid("A custom provider needs an API key.");
		const discover = optionalBoolean(input.discover);
		if (discover && compatibility !== "openai") invalid("Model discovery needs an OpenAI-compatible provider.");
		const models = input.models ?? [];
		if (!Array.isArray(models) || models.length > 128) invalid("The model list is malformed.");
		for (const model of models)
			if (text(model, 256, "A model id is malformed.").includes(",")) invalid("A model id is malformed.");
		if (models.length === 0 && !discover) invalid("Give at least one model id or enable discovery.");
		return this.#add(
			id,
			optionalBoolean(input.replace),
			baseUrl,
			{ compatibility, api, providerId: id, displayName, baseUrl, apiKey, models: models as string[], discover },
			optionalBoolean(input.keepStoredKey),
		);
	}

	async #setEndpoint(input: Record<string, unknown>): Promise<ProviderSetupSaved> {
		const provider = this.#endpointProvider(input.provider);
		this.#refuseExtensionProvider(provider);
		const spec = ENDPOINTS[provider]!;
		const raw = input.values;
		if (typeof raw !== "object" || raw === null || Array.isArray(raw)) invalid("The endpoint values are malformed.");
		const fields = endpointFields(provider);
		const values: Record<string, string> = {};
		for (const [field, value] of Object.entries(raw)) {
			if (!fields.some(candidate => candidate.id === field)) invalid("The request has an unknown field.");
			values[field] = text(value, 2048, "An endpoint value is malformed.");
		}
		for (const field of fields)
			if (field.required && values[field.id] === undefined) invalid(`${field.label} is required.`);
		const baseUrl = endpointUrl(spec.compose(values), spec.rule);
		const registry = this.#session.modelRegistry;
		const auth = registry.authStorage;
		const storageProvider = resolveOAuthStorageProvider(provider);
		const remote = !isDirectLoopbackHost(new URL(baseUrl).hostname);
		const keepStoredKey = optionalBoolean(input.keepStoredKey);
		// Resolve every stored key command before taking the lock; inside it nothing runs and a row
		// added or changed since then counts as no key.
		if (spec.keyless) await this.#storedKeyResolves(provider, baseUrl);
		this.#assertCurrent();
		let refuseMove: (() => void) | undefined;
		let recheckKeyless: (() => void) | undefined;
		let verifyCredentialBinding: (() => void) | undefined;
		let originTransition: CredentialOriginTransition | undefined;
		let originPin: { provider: string; baseUrl: string } | undefined;
		let needsKey = false;
		const commit = this.#reloadAtCommit();
		// The service signal aborts on retirement: nothing is written once the lock is held after that.
		try {
			await updateModelsConfigProvider(
				this.#modelsPath(),
				provider,
				async current => {
					// Capture persisted row revisions before loading the credentials used for the auth decision.
					let credentialRows = spec.keyless ? auth.listCredentialRemovalTargets(storageProvider) : undefined;
					// Persisted credential state, re-read inside this write's models.yml lock: a stale cache
					// must not write `auth: none` over a key another process already stored.
					// A broker store answers from a fresh snapshot, so a key another client already stored is seen.
					await auth.reloadFresh();
					this.#assertCurrent();
					// A saved address with a query is never overwritten. An env address with one is shown by
					// endpoint.get without it, so only writing that redacted value back is refused (it would
					// silently drop the query); a different address may still override the env one.
					const envInEffect = spec.envFirst || !current?.baseUrl;
					const envUrl = envInEffect ? spec.env() : undefined;
					const redactedEnvWriteBack =
						envUrl !== undefined &&
						Boolean(URL.parse(envUrl)?.search) &&
						displayUrl(envUrl)?.replace(/\/$/, "") === baseUrl.replace(/\/$/, "");
					if ((current?.baseUrl && URL.parse(current.baseUrl)?.search) || redactedEnvWriteBack)
						throw new ProviderSetupError(
							"unsupported_endpoint",
							"This provider's current address has a ? part, so it can't be changed here.",
						);
					// Credentials follow the provider: moving them to another origin is the caller's explicit choice.
					// The prior origin is the endpoint in effect, with the runtime's precedence (Azure: env first).
					const prior = spec.envFirst ? (spec.env() ?? current?.baseUrl) : (current?.baseUrl ?? spec.env());
					// Resolve the effective prior endpoint once: the move guard, credential pin and
					// transition must agree on it, including the registry and provider default endpoints.
					const priorEndpoint = this.#previousEndpointUrl(provider, prior);
					// The entry is kept across the change, with whatever key and headers it sends.
					const savedSends = entrySendsCredential(current);
					refuseMove = () => {
						const moves = this.#movesCredential(
							provider,
							priorEndpoint,
							baseUrl,
							savedSends,
							false,
							current !== undefined,
						);
						if (!keepStoredKey && moves) throw this.#moveRefusal();
					};
					refuseMove();
					// Pin legacy unbound rows to the address they were already sent to before the move,
					// so neither a kept key nor a crash after the rename can pair them with the new
					// origin (#8202). Existing bindings are left untouched.
					if (
						priorEndpoint &&
						endpointOrigin(priorEndpoint) &&
						endpointOrigin(priorEndpoint) !== endpointOrigin(baseUrl)
					) {
						const transition = await auth.beginCredentialOriginTransition(provider, priorEndpoint);
						originTransition = transition;
						await transition.verify();
						await auth.reloadFresh();
						originPin = { provider, baseUrl: priorEndpoint };
						verifyCredentialBinding = () => {
							if (auth.hasUnboundCredentials(provider))
								throw new ProviderSetupError(
									"busy",
									"This provider's credentials changed while saving. Try again.",
								);
						};
						verifyCredentialBinding();
						const bound = transition.bound;
						if (bound > 0 && spec.keyless) {
							credentialRows = auth.listCredentialRemovalTargets(storageProvider);
						}
					}
					const next: ProviderConfig = { ...structuredClone(spec.entry ?? {}), ...current, baseUrl };
					if (spec.keyless) {
						// A declaration (`credential: store`, `apiKeyEnv`) counts only when a key actually resolves.
						// Stored API keys count only when one yields a key (a `!command` that fails or prints
						// nothing does not, keepStoredKey or not), as resolved before the lock: no command runs
						// here. Other credentials (env, sign-ins) still count; the runtime passes over a stored key
						// that yields nothing to a runtime key, the config override or the provider's env key,
						// unless a credential pin holds it.
						const keyResolves = () =>
							literalKeyResolves(next.apiKey) ||
							Boolean(next.apiKeyEnv && $rotatingCredentialEnv(next.apiKeyEnv)?.trim()) ||
							(this.#hasStoredKey(provider)
								? this.#storedKeyResolvedBeforeLock(provider, baseUrl) ||
									(!auth.hasAnyCredentialPin(provider) && this.#ambientKey(provider))
								: auth.hasAuth(provider, this.#credentialSessionId, {
										owner: registry.getAuthStorageOwner(),
									}));
						if (keyResolves()) {
							if (next.auth === "none") delete next.auth;
						} else if (next.apiKeyEnv || next.credential) {
							// `auth: none` cannot sit beside a declaration, and without it no models load.
							throw new ProviderSetupError(
								"credential_required",
								"This provider's settings name a key that isn't available. Save the key, or remove it from the provider's settings.",
							);
						} else if (spec.keyless === "loopback" && remote) {
							// An entry that lists its own models cannot load without a credential source, and
							// `auth: none` is not one here: refused before anything is written.
							if (next.models?.length)
								throw new ProviderSetupError(
									"credential_required",
									"This provider's settings list their own models, which need a key at an address that isn't on this computer. Add a key to its settings, or remove the models from them.",
								);
							// A key is stored for the address in effect, so none can exist for an address not
							// saved yet. The entry is saved needing a key: without `auth: none` nothing is
							// requested there until a key resolves for it, and a stored one binds to this address.
							needsKey = true;
							if (next.auth === "none") delete next.auth;
						} else next.auth ??= "none";
						if (next.auth === "none") {
							recheckKeyless = () => {
								if (
									!Bun.deepEquals(credentialRows, auth.listCredentialRemovalTargets(storageProvider)) ||
									keyResolves()
								)
									throw new ProviderSetupError(
										"busy",
										"This provider's credentials changed while saving. Try again.",
									);
							};
						}
					}
					return next;
				},
				this.#abort.signal,
				this.#commitUnderCredentialLock(
					() => {
						refuseMove?.();
						recheckKeyless?.();
						verifyCredentialBinding?.();
					},
					commit,
					() => originPin,
				),
			)
				.catch((error: unknown) => {
					throw settingsChangedAsBusy(error);
				})
				.finally(commit.release);
		} finally {
			const transition = originTransition;
			originTransition = undefined;
			if (transition) await transition.release();
		}
		const shadowed = spec.envFirst && spec.env() !== undefined;
		return {
			provider,
			saved: true,
			...(shadowed ? { shadowedBy: "env" } : {}),
			...(await this.#refresh(provider, commit, needsKey)),
		};
	}

	async close(): Promise<void> {
		this.#closed = true;
		this.#abort.abort();
		for (const unregister of this.#unregister.splice(0)) unregister();
		const task = this.#task;
		if (!task) return;
		const deadline = Promise.withResolvers<void>();
		const timer = setTimeout(deadline.resolve, 1000);
		try {
			await Promise.race([task.catch(() => undefined), deadline.promise]);
		} finally {
			clearTimeout(timer);
		}
	}
}

/** models.yml changed this provider's entry mid-write (an outside edit): retryable, nothing written. */
function settingsChangedAsBusy(error: unknown): unknown {
	return error instanceof ModelsConfigChangedError
		? new ProviderSetupError("busy", "The provider settings changed meanwhile; try again.")
		: error;
}

/** Whether a models.yml `apiKeyEnv` names a variable set in the trusted environment. */
function envKeyResolves(name: string): boolean {
	return Boolean($rotatingCredentialEnv(name)?.trim());
}

/**
 * Whether a models.yml `apiKey` yields a key, by the runtime's own resolver: an env var of that
 * name, else the value itself as the literal key. A `!command` is not run at save time.
 */
function literalKeyResolves(apiKey: string | undefined): boolean {
	return Boolean(apiKey && resolveApiKeyConfig(apiKey)?.trim());
}

/**
 * Whether a models.yml entry, as it will be saved, sends a credential of its own with requests: a key
 * that resolves (`apiKey`, a set `apiKeyEnv`, either under `openaiCompat`), any configured header, or
 * any header or body field a `requestTransform` adds (each at provider, model or override level; a
 * field's purpose can't be told from its name).
 */
function entrySendsCredential(entry: ProviderConfig | undefined): boolean {
	if (!entry) return false;
	const nonEmpty = (fields: Record<string, unknown> | undefined) =>
		fields !== undefined && Object.values(fields).some(value => value !== null && value !== undefined);
	type Level = Pick<ProviderConfig, "headers" | "requestTransform">;
	const sends = (level: Level | undefined) =>
		nonEmpty(level?.headers) ||
		nonEmpty(level?.requestTransform?.setHeaders) ||
		nonEmpty(level?.requestTransform?.extraBody);
	return (
		literalKeyResolves(entry.apiKey) ||
		Boolean(entry.apiKeyEnv && envKeyResolves(entry.apiKeyEnv)) ||
		literalKeyResolves(entry.openaiCompat?.apiKey) ||
		Boolean(entry.openaiCompat?.apiKeyEnv && envKeyResolves(entry.openaiCompat.apiKeyEnv)) ||
		sends(entry) ||
		(entry.models ?? []).some(sends) ||
		Object.values(entry.modelOverrides ?? {}).some(sends)
	);
}

/** Discovery probe whose failures stay a fixed code instead of endpoint/exception text. */
async function probeModels(input: ProviderDiscoveryProbeInput): Promise<ProviderDiscoveryProbeResult> {
	let result: ProviderDiscoveryProbeResult | undefined;
	try {
		result = await probeOpenAIModelsList(input);
	} catch {
		result = undefined;
	}
	if (!result || result.models.length === 0)
		throw new ProviderSetupError("discovery_failed", "The endpoint did not return a usable model list.");
	return result;
}
