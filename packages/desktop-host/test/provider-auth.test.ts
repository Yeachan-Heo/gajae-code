import { describe, expect, test } from "bun:test";
import {
	AuthorizationBrokerManagedError,
	AuthorizationKeyRejectedError,
	type AuthorizationProviderStatus,
	type ProviderCatalogStatus,
	ProviderSetupError,
	type ProviderSetupErrorCode,
} from "@gajae-code/coding-agent/sdk";
import type { DesktopAuthErrorCode } from "../src/protocol";
import {
	listsProvider,
	ProviderRequestFailure,
	projectAuthProvider,
	projectSetupSaved,
	providerRequestFailure,
} from "../src/provider-auth";

/** The code the renderer receives, or `undefined` for a plain error whose sentence is shown. */
function projected(error: unknown): { code?: DesktopAuthErrorCode; message: string } {
	const failure = providerRequestFailure(error);
	if (failure instanceof ProviderRequestFailure) return { code: failure.code, message: failure.message };
	if (failure instanceof Error) return { message: failure.message };
	throw new Error("Expected an error");
}

describe("providerRequestFailure", () => {
	const setupCodes: [ProviderSetupErrorCode, DesktopAuthErrorCode | undefined][] = [
		["already_exists", "already_exists"],
		["discovery_failed", "discovery_failed"],
		["signed_in_accounts", "signed_in_accounts"],
		["credential_required", "credential_required"],
		["credential_rebind_required", "credential_rebind_required"],
		["unsupported_endpoint", "unsupported_endpoint"],
		["resource_gone", "resource_gone"],
		["provider_setup_failed", "provider_setup_failed"],
		["busy", "busy"],
		// A lock that retrying cannot clear keeps its own code, so the app does not say "try again in a moment".
		["settings_locked", "settings_locked"],
		// A setup service unusable for this registry is a plain failure, never "not in this build".
		["unavailable", "unknown"],
		// The SDK's own sentence names what to fix; it crosses without a code.
		["invalid_input", undefined],
	];

	test.each(setupCodes)("maps the provider setup code %s", (code, expected) => {
		const result = projected(new ProviderSetupError(code, `Fixed text for ${code}.`));
		expect(result.code).toBe(expected);
		expect(result.message).toBe(`Fixed text for ${code}.`);
	});

	test("keeps the SDK's fixed upgrade guidance for a broker without origin binding", () => {
		const message =
			"The credential broker must be upgraded before this provider's address can be changed. Upgrade and restart the auth broker, then try again.";
		expect(projected(new ProviderSetupError("unavailable", message))).toEqual({ message });
		expect(projected(new ProviderSetupError("unavailable", `${message} Extra detail.`)).code).toBe("unknown");
	});

	test("names an add's pasted key refused on a broker-backed store, and only that", () => {
		const refused = providerRequestFailure(new ProviderSetupError("unavailable", "Fixed broker text."), true);
		expect(refused).toBeInstanceOf(ProviderRequestFailure);
		expect((refused as ProviderRequestFailure).code).toBe("broker_key_unsupported");
		const other = providerRequestFailure(new ProviderSetupError("busy", "Fixed busy text."), true);
		expect((other as ProviderRequestFailure).code).toBe("busy");
	});

	test("keeps a key-check refusal's code and the broker refusal's code", () => {
		expect(projected(new AuthorizationKeyRejectedError("invalid_key")).code).toBe("invalid_key");
		expect(projected(new AuthorizationKeyRejectedError("provider_unavailable")).code).toBe("provider_unavailable");
		expect(projected(new AuthorizationBrokerManagedError()).code).toBe("broker_managed");
	});

	test("codes the authorization slot's busy refusal and passes anything else through untouched", () => {
		expect(projected(Object.assign(new Error("Authorization is busy"), { code: "busy" })).code).toBe("busy");
		const other = new Error("Authorization operation failed or is no longer available");
		expect(providerRequestFailure(other)).toBe(other);
	});
});

describe("projectSetupSaved", () => {
	const status = (catalogStatus: ProviderCatalogStatus, keyRequiredBeforeRequest?: true) =>
		projectSetupSaved(
			{
				provider: "vllm",
				saved: true,
				catalogRefreshed: false,
				catalogStatus,
				...(keyRequiredBeforeRequest ? { keyRequiredBeforeRequest } : {}),
			},
			true,
		).catalogStatus;

	test("a save that requested nothing for want of a key needs a key, under either SDK status", () => {
		expect(status("unreachable", true)).toBe("key_required");
		expect(status("unauthenticated", true)).toBe("key_required");
	});

	test("an absent keyRequiredBeforeRequest leaves the SDK's status standing", () => {
		expect(status("unreachable")).toBe("unreachable");
		expect(status("unauthenticated")).toBe("unauthenticated");
		expect(status("empty")).toBe("empty");
	});
});

describe("projectAuthProvider", () => {
	const status = (overrides: Partial<AuthorizationProviderStatus>): AuthorizationProviderStatus => ({
		provider: "fixture",
		displayName: "Fixture",
		category: "api-key",
		methods: { apiKey: { required: true, validates: false, envVars: [] } },
		canEnroll: false,
		canStoreApiKey: true,
		stored: false,
		configured: false,
		credentialKinds: [],
		...overrides,
	});
	const docsUrl = (value: string | undefined) => projectAuthProvider(status({ docsUrl: value }), "~/.gjc").docsUrl;

	test("passes a setup page only when the system browser may open it", () => {
		expect(docsUrl("https://console.example.com/keys")).toBe("https://console.example.com/keys");
		expect(docsUrl(undefined)).toBeUndefined();
		// What the app's opener refuses is not offered as a link.
		expect(docsUrl("http://console.example.com/keys")).toBeUndefined();
		expect(docsUrl("https://user:secret@console.example.com/keys")).toBeUndefined();
		expect(docsUrl("file:///etc/hosts")).toBeUndefined();
		expect(docsUrl("not a url")).toBeUndefined();
		expect(docsUrl(`https://console.example.com/${"k".repeat(2048)}`)).toBeUndefined();
	});

	test("lists a provider with no method only while something is stored, as removal only", () => {
		const bare = status({ methods: {}, canStoreApiKey: false });
		expect(listsProvider(bare)).toBe(false);
		const stored = { ...bare, stored: true };
		expect(listsProvider(stored)).toBe(true);
		expect(projectAuthProvider(stored, "~/.gjc").removalOnly).toBe(true);
		// A headless-only provider stays out whatever is stored, and one with a method is not removal only.
		expect(listsProvider({ ...stored, desktopHidden: true })).toBe(false);
		expect(projectAuthProvider(status({ stored: true }), "~/.gjc").removalOnly).toBeUndefined();
	});
});
