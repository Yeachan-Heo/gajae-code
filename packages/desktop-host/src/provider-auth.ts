import {
	type AuthorizationAccount,
	type AuthorizationAccountRemoved,
	AuthorizationBrokerManagedError,
	type AuthorizationFlowState,
	type AuthorizationImportApplied,
	type AuthorizationImportCandidate,
	AuthorizationKeyRejectedError,
	type AuthorizationProviderStatus,
	type ProviderEndpointState,
	type ProviderPresetSummary,
	ProviderSetupError,
	type ProviderSetupErrorCode,
	type ProviderSetupSaved,
} from "@gajae-code/coding-agent/sdk";
import type {
	DesktopAccountRemoveResult,
	DesktopAuthAccount,
	DesktopAuthErrorCode,
	DesktopAuthProvider,
	DesktopAuthState,
	DesktopImportCandidate,
	DesktopImportResult,
	DesktopProviderAuthMethods,
	DesktopProviderEndpoint,
	DesktopProviderPreset,
	DesktopProviderSetupResult,
} from "./protocol";

/** A provider request refused for a reason the renderer words itself, from the code. */
export class ProviderRequestFailure extends Error {
	constructor(
		readonly code: DesktopAuthErrorCode,
		message: string,
	) {
		super(message);
		this.name = "ProviderRequestFailure";
	}
}

/**
 * An SDK provider failure as the renderer may see it. Every SDK text here is a fixed literal.
 * A refusal with its own fix keeps a code the renderer words, because several SDK sentences name
 * protocol fields (`keepStoredKey`, `auth.accounts.remove`) rather than what to do in the app.
 * `invalid_input` keeps only its sentence, which names the value to fix. A setup service that is
 * not usable for this registry reads as a plain failure, never as "not in this build", except for an
 * add whose pasted key a broker-backed store refuses (`pastedKeyOnBroker`), which the app explains.
 * The switch is exhaustive so a new SDK code fails the typecheck instead of falling through as `unknown`.
 */
export function providerRequestFailure(error: unknown, pastedKeyOnBroker = false): unknown {
	if (error instanceof AuthorizationKeyRejectedError) return new ProviderRequestFailure(error.code, error.message);
	if (error instanceof AuthorizationBrokerManagedError)
		return new ProviderRequestFailure("broker_managed", error.message);
	if (error instanceof ProviderSetupError) {
		const code: ProviderSetupErrorCode = error.code;
		switch (code) {
			case "already_exists":
			case "discovery_failed":
			case "signed_in_accounts":
			case "credential_required":
			case "credential_rebind_required":
			case "unsupported_endpoint":
			case "resource_gone":
			case "provider_setup_failed":
			case "busy":
			case "settings_locked":
				return new ProviderRequestFailure(code, error.message);
			case "invalid_input":
				return new Error(error.message);
			case "unavailable":
				// The SDK shares this code with generic setup failures. Only its fixed
				// broker-upgrade sentence should bypass the renderer's generic retry text.
				if (
					error.message ===
					"The credential broker must be upgraded before this provider's address can be changed. Upgrade and restart the auth broker, then try again."
				)
					return new Error(error.message);
				return new ProviderRequestFailure(pastedKeyOnBroker ? "broker_key_unsupported" : "unknown", error.message);
			default: {
				const unhandled: never = code;
				return new ProviderRequestFailure("unknown", String(unhandled));
			}
		}
	}
	// The authorization slot (a key store, account removal or import beside another change, a
	// discovery still stopping) answers `busy` with a fixed text. A key for a provider with no
	// single known address yet answers `credential_origin_required`; both carry only a code.
	const code = error instanceof Error ? (error as Error & { code?: unknown }).code : undefined;
	if (code === "busy" || code === "credential_origin_required")
		return new ProviderRequestFailure(code, (error as Error).message);
	return error;
}

export function isProviderStatusList(value: unknown): value is AuthorizationProviderStatus[] {
	return Array.isArray(value) && value.every(item => !!item && typeof item === "object" && "canEnroll" in item);
}

/**
 * `removable` answers whether `auth.accounts.remove` can delete the account here. The SDK refuses
 * a row the local store cannot remove (an auth broker's) with `broker_managed`, and that refusal
 * stays the authority; this flag only keeps the app from offering a Remove it would refuse.
 */
export function projectAccounts(value: unknown, removable: (accountId: string) => boolean): DesktopAuthAccount[] {
	if (!Array.isArray(value)) throw new Error("Invalid account list response");
	return (value as AuthorizationAccount[]).map(account => ({
		id: account.id,
		kind: account.kind,
		label: account.label,
		active: account.active,
		removable: removable(account.id),
	}));
}

export function isAccountRemoved(value: unknown): value is AuthorizationAccountRemoved {
	return !!value && typeof value === "object" && (value as { removed?: unknown }).removed === true;
}

export function projectAccountRemoved(
	value: AuthorizationAccountRemoved,
	catalogRefreshed: boolean,
): DesktopAccountRemoveResult {
	return {
		provider: value.provider,
		accountId: value.accountId,
		removed: true,
		catalogRefreshed: value.catalogRefreshed && catalogRefreshed,
	};
}

export function projectImportCandidates(value: unknown): DesktopImportCandidate[] {
	if (!Array.isArray(value)) throw new Error("Invalid import discovery response");
	return (value as AuthorizationImportCandidate[]).map(candidate => ({
		id: candidate.id,
		provider: candidate.provider,
		origin: candidate.origin,
		label: candidate.label,
		kind: candidate.kind,
		...(candidate.expired ? { expired: true as const } : {}),
	}));
}

export function projectImportApplied(
	value: AuthorizationImportApplied,
	catalogRefreshed: boolean,
): DesktopImportResult {
	return {
		results: value.results.map(result => ({ id: result.id, provider: result.provider, outcome: result.outcome })),
		catalogRefreshed: value.catalogRefreshed && catalogRefreshed,
	};
}

export function projectPresets(value: unknown): DesktopProviderPreset[] {
	if (!Array.isArray(value)) throw new Error("Invalid preset list response");
	return (value as ProviderPresetSummary[]).map(preset => ({
		id: preset.id,
		name: preset.name,
		description: preset.description,
		compatibility: preset.compatibility,
		baseUrl: preset.baseUrl,
		requiresBaseUrl: preset.requiresBaseUrl,
		needsKey: preset.needsKey,
		keyStored: preset.keyStored,
		provider: preset.provider,
		configured: preset.configured,
		configuredBaseUrl: preset.configuredBaseUrl,
	}));
}

export function projectEndpoint(value: ProviderEndpointState): DesktopProviderEndpoint {
	return {
		provider: value.provider,
		fields: value.fields.map(field => ({ ...field })),
		values: { ...value.values },
		source: { ...value.source },
		...(value.keyless !== undefined ? { keyless: value.keyless } : {}),
	};
}

/**
 * The SDK requests nothing from a server that takes a key only off this computer (vLLM, SGLang)
 * until a key resolves for the saved address. It reports that save as `unreachable`, or as
 * `unauthenticated` where it names the missing key itself. Either is `key_required` here: the
 * endpoint is read back as not keyless (`keyless: false`) and no credential is in effect for it, so
 * no server was asked and no key was refused. With a credential in effect both statuses stand.
 */
export function keyRequiredBeforeAnyRequest(
	saved: DesktopProviderSetupResult,
	endpoint: ProviderEndpointState,
	status: AuthorizationProviderStatus | undefined,
): DesktopProviderSetupResult {
	const unasked = saved.catalogStatus === "unreachable" || saved.catalogStatus === "unauthenticated";
	return unasked && endpoint.keyless === false && status?.configured === false
		? { ...saved, catalogStatus: "key_required" }
		: saved;
}

export function projectSetupSaved(value: ProviderSetupSaved, catalogRefreshed: boolean): DesktopProviderSetupResult {
	// The SDK's reason wins: it says why the provider's own list is missing. Without one, a false
	// result means the app's model lists failed to refresh after the save.
	return {
		provider: value.provider,
		catalogRefreshed: value.catalogRefreshed && catalogRefreshed,
		...(!value.catalogRefreshed && value.catalogStatus ? { catalogStatus: value.catalogStatus } : {}),
		...(value.credential ? { credential: value.credential } : {}),
		...(value.shadowedBy ? { shadowedBy: value.shadowedBy } : {}),
	};
}

/** No way to set the provider up: the SDK reports such a row only so what is stored for it can be removed. */
function offersNoMethod({ methods }: AuthorizationProviderStatus): boolean {
	return !(methods.signIn || methods.apiKey || methods.endpoint || methods.external || methods.keyless);
}

/**
 * Whether the app lists the provider: it is not headless-only, and it either offers at least one
 * method or has something stored that can only be removed (a provider gjc no longer signs in to).
 */
export function listsProvider(status: AuthorizationProviderStatus): boolean {
	if (status.desktopHidden) return false;
	return !offersNoMethod(status) || status.stored;
}

/**
 * The catalog's methods as the protocol carries them (mutable copies of its readonly lists). Its
 * guidance names the settings folder as `<agentDir>`; the app shows the folder itself.
 */
function desktopMethods(methods: AuthorizationProviderStatus["methods"], agentDir: string): DesktopProviderAuthMethods {
	const hint = (text: string) => text.replaceAll("<agentDir>", agentDir);
	return {
		...(methods.signIn ? { signIn: { ...methods.signIn } } : {}),
		...(methods.apiKey ? { apiKey: { ...methods.apiKey, envVars: [...methods.apiKey.envVars] } } : {}),
		...(methods.endpoint
			? {
					endpoint: {
						fields: methods.endpoint.fields.map(field => ({ ...field })),
						...(methods.endpoint.hint ? { hint: hint(methods.endpoint.hint) } : {}),
					},
				}
			: {}),
		...(methods.external ? { external: { hint: hint(methods.external.hint) } } : {}),
		...(methods.keyless ? { keyless: true as const } : {}),
	};
}

/** The catalog's setup page when the system browser may open it: HTTPS, no credentials, bounded. */
function setupPage(value: string | undefined): string | undefined {
	if (!value || value.length > 2048) return undefined;
	try {
		const url = new URL(value);
		return url.protocol === "https:" && !url.username && !url.password ? url.href : undefined;
	} catch {
		return undefined;
	}
}

/** `agentDir` is the settings folder as the user reads it, the home directory shortened to `~`. */
export function projectAuthProvider(status: AuthorizationProviderStatus, agentDir: string): DesktopAuthProvider {
	const docsUrl = setupPage(status.docsUrl);
	return {
		id: status.provider,
		name: status.displayName || status.provider,
		category: status.category,
		methods: desktopMethods(status.methods, agentDir),
		configured: status.configured,
		stored: status.stored,
		credentialKinds: [...status.credentialKinds],
		canSignIn: status.canEnroll,
		canStoreKey: status.canStoreApiKey,
		...(docsUrl ? { docsUrl } : {}),
		...(offersNoMethod(status) ? { removalOnly: true as const } : {}),
	};
}

/**
 * The prompt as the renderer may show it. The SDK has already redacted and bounded provider
 * text; the Host redacts again against the secrets it knows (keys the app sent, stored tokens).
 */
export function projectAuthPrompt(
	state: AuthorizationFlowState,
	redact: (text: string) => string,
): DesktopAuthState["prompt"] {
	const prompt = state.prompt;
	if (!prompt) return undefined;
	return {
		id: prompt.id,
		message: redact(prompt.message),
		allowEmpty: prompt.allowEmpty,
		kind: prompt.kind,
		...(prompt.placeholder ? { placeholder: redact(prompt.placeholder) } : {}),
		...(prompt.fallback ? { fallback: true as const } : {}),
	};
}

/** The flow's progress line (while it runs) and error code (once it failed). */
export function projectAuthFlowExtras(
	state: AuthorizationFlowState,
	redact: (text: string) => string,
): Pick<DesktopAuthState, "progress" | "errorCode"> {
	const active = state.status === "authorizing" || state.status === "waiting";
	return {
		...(active && state.progress ? { progress: redact(state.progress) } : {}),
		...(state.status === "error" && state.errorCode ? { errorCode: state.errorCode } : {}),
	};
}
