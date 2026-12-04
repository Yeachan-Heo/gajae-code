import { describe, expect, test } from "bun:test";
import {
	AuthorizationBrokerManagedError,
	AuthorizationKeyRejectedError,
	ProviderSetupError,
	type ProviderSetupErrorCode,
} from "@gajae-code/coding-agent/sdk";
import type { DesktopAuthErrorCode } from "../src/protocol";
import { ProviderRequestFailure, providerRequestFailure } from "../src/provider-auth";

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
