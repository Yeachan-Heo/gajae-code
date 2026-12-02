import type { AuthorizationFlowState, AuthorizationProviderStatus } from "@gajae-code/coding-agent/sdk";
import type {
	DesktopAuthErrorCode,
	DesktopAuthProvider,
	DesktopAuthState,
	DesktopProviderAuthMethods,
	DesktopProviderCategory,
} from "./protocol";

/** Longest provider-supplied line (prompt, placeholder, progress) the Host passes on. */
const MAX_PROVIDER_TEXT = 500;

const AUTH_ERROR_CODES = new Set<DesktopAuthErrorCode>([
	"invalid_key",
	"network",
	"timeout",
	"provider_rejected",
	"cancelled",
	"unsafe_url",
	"unavailable",
	"unknown",
]);
const PROMPT_KINDS = new Set(["secret", "text", "email", "url", "code"] as const);
type PromptKind = NonNullable<NonNullable<DesktopAuthState["prompt"]>["kind"]>;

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

/** Provider setup the public SDK cannot do yet: visibly refused, never a silent no-op. */
export function providerSetupUnavailable(): ProviderRequestFailure {
	return new ProviderRequestFailure("unavailable", "This kind of provider setup isn't available in the app yet.");
}

export function authErrorCode(value: unknown): DesktopAuthErrorCode | undefined {
	return typeof value === "string" && AUTH_ERROR_CODES.has(value as DesktopAuthErrorCode)
		? (value as DesktopAuthErrorCode)
		: undefined;
}

/**
 * The provider-catalog fields a newer SDK status carries. Until the SDK's provider auth catalog
 * reaches this build, they are absent and `providerAuthMetadata` derives them from the v1 flags.
 */
interface ProviderStatusMetadata {
	displayName?: string;
	category?: DesktopProviderCategory;
	methods?: DesktopProviderAuthMethods;
	docsUrl?: string;
	desktopHidden?: boolean;
}

function catalogMetadata(status: AuthorizationProviderStatus): ProviderStatusMetadata {
	return status as AuthorizationProviderStatus & ProviderStatusMetadata;
}

/**
 * The display name, group and methods of one provider. A status from the SDK's provider catalog
 * is used as it is; an older status is described from what it admits: sign-in as a browser
 * sign-in (a subscription), a key as a key paste that replaces a sign-in.
 */
export function providerAuthMetadata(
	status: AuthorizationProviderStatus,
	oauthNames: ReadonlyMap<string, string>,
): { name: string; category: DesktopProviderCategory; methods: DesktopProviderAuthMethods; docsUrl?: string } {
	const metadata = catalogMetadata(status);
	const name = metadata.displayName || oauthNames.get(status.provider) || status.provider;
	if (metadata.methods && metadata.category)
		return {
			name,
			category: metadata.category,
			methods: structuredClone(metadata.methods),
			...(metadata.docsUrl ? { docsUrl: metadata.docsUrl } : {}),
		};
	const methods: DesktopProviderAuthMethods = {};
	if (status.canEnroll) methods.signIn = { kind: "browser" };
	if (status.canStoreApiKey)
		methods.apiKey = { required: true, validates: false, envVars: [], replacesSignIn: status.canEnroll };
	return { name, category: status.canEnroll ? "subscription" : "api-key", methods };
}

/** Whether the app lists the provider: it offers at least one method and is not headless-only. */
export function listsProvider(status: AuthorizationProviderStatus): boolean {
	const metadata = catalogMetadata(status);
	if (metadata.desktopHidden) return false;
	const methods = metadata.methods;
	if (!methods) return status.canEnroll || status.canStoreApiKey;
	return !!(methods.signIn || methods.apiKey || methods.endpoint || methods.external || methods.keyless);
}

export function projectAuthProvider(
	status: AuthorizationProviderStatus,
	oauthNames: ReadonlyMap<string, string>,
): DesktopAuthProvider {
	const { name, category, methods, docsUrl } = providerAuthMetadata(status, oauthNames);
	return {
		id: status.provider,
		name,
		category,
		methods,
		...(docsUrl ? { docsUrl } : {}),
		configured: status.configured,
		stored: status.stored,
		credentialKinds: [...status.credentialKinds],
		canSignIn: status.canEnroll,
		canStoreKey: status.canStoreApiKey,
	};
}

/** The prompt and flow fields a newer SDK flow state carries; absent until it reaches this build. */
interface FlowStateMetadata {
	prompt?: { placeholder?: string; kind?: string; fallback?: boolean };
	progress?: string;
	errorCode?: string;
}

function bounded(text: string): string {
	return text.length > MAX_PROVIDER_TEXT ? `${text.slice(0, MAX_PROVIDER_TEXT - 1)}…` : text;
}

/**
 * The prompt as the renderer may show it: provider text redacted and bounded, an unknown kind
 * dropped (the renderer then treats the answer as a secret).
 */
export function projectAuthPrompt(
	state: AuthorizationFlowState,
	redact: (text: string) => string,
): DesktopAuthState["prompt"] {
	if (!state.prompt) return undefined;
	const extra: NonNullable<FlowStateMetadata["prompt"]> =
		(state as AuthorizationFlowState & FlowStateMetadata).prompt ?? {};
	const kind = PROMPT_KINDS.has(extra.kind as PromptKind) ? (extra.kind as PromptKind) : undefined;
	return {
		id: state.prompt.id,
		message: bounded(redact(state.prompt.message)),
		allowEmpty: state.prompt.allowEmpty,
		...(extra.placeholder ? { placeholder: bounded(redact(extra.placeholder)) } : {}),
		...(kind ? { kind } : {}),
		...(extra.fallback === true ? { fallback: true as const } : {}),
	};
}

/** The flow's progress line and error code, when the SDK reports them. */
export function projectAuthFlowExtras(
	state: AuthorizationFlowState,
	redact: (text: string) => string,
): Pick<DesktopAuthState, "progress" | "errorCode"> {
	const extra = state as AuthorizationFlowState & FlowStateMetadata;
	const active = state.status === "authorizing" || state.status === "waiting";
	const errorCode = state.status === "error" ? authErrorCode(extra.errorCode) : undefined;
	return {
		...(active && extra.progress ? { progress: bounded(redact(extra.progress)) } : {}),
		...(errorCode ? { errorCode } : {}),
	};
}
