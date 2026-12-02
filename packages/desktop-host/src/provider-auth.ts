import {
	type AuthorizationFlowState,
	AuthorizationKeyRejectedError,
	type AuthorizationProviderStatus,
} from "@gajae-code/coding-agent/sdk";
import type {
	DesktopAuthErrorCode,
	DesktopAuthProvider,
	DesktopAuthState,
	DesktopProviderAuthMethods,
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

/** Provider setup the public SDK cannot do yet: visibly refused, never a silent no-op. */
export function providerSetupUnavailable(): ProviderRequestFailure {
	return new ProviderRequestFailure("unavailable", "This kind of provider setup isn't available in the app yet.");
}

/** The SDK's key-check refusal as a coded failure; any other error passes through unchanged. */
export function providerKeyFailure(error: unknown): unknown {
	return error instanceof AuthorizationKeyRejectedError
		? new ProviderRequestFailure(error.code, error.message)
		: error;
}

/** Whether the app lists the provider: it offers at least one method and is not headless-only. */
export function listsProvider(status: AuthorizationProviderStatus): boolean {
	if (status.desktopHidden) return false;
	const { methods } = status;
	return !!(methods.signIn || methods.apiKey || methods.endpoint || methods.external || methods.keyless);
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

/** `agentDir` is the settings folder as the user reads it, the home directory shortened to `~`. */
export function projectAuthProvider(status: AuthorizationProviderStatus, agentDir: string): DesktopAuthProvider {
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
