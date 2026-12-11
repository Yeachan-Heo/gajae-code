import { describe, expect, test } from "bun:test";
import { credentialSecrets, exposesCredential } from "../src/credential-exposure";

describe("exposesCredential", () => {
	const secrets = ["sk-access-0123456789abcdef", "rt-refresh-fedcba9876543210"];
	test("flags a value holding a whole secret or an eight-character run of one", () => {
		expect(exposesCredential("sk-access-0123456789abcdef", secrets)).toBe(true);
		expect(exposesCredential("acct-0123456789ab", secrets)).toBe(true);
		expect(exposesCredential("id:fedcba98", secrets)).toBe(true);
	});
	test("passes ordinary identities and short shared fragments", () => {
		expect(exposesCredential("person@example.com", secrets)).toBe(false);
		expect(exposesCredential("acct-0123", secrets)).toBe(false);
		expect(exposesCredential("anything", [""])).toBe(false);
	});
	test("matches a short secret only whole", () => {
		expect(exposesCredential("user-abc", ["abc"])).toBe(true);
		expect(exposesCredential("user-ab", ["abc"])).toBe(false);
	});
});

describe("credentialSecrets", () => {
	test("lists an API key, or an OAuth access and refresh token", () => {
		expect(credentialSecrets({ type: "api_key", key: "sk-key" })).toEqual(["sk-key"]);
		expect(credentialSecrets({ type: "oauth", access: "at", refresh: "rt", expires: 0 })).toEqual(["at", "rt"]);
	});
	test("skips a field a malformed stored row does not hold as a string", () => {
		const malformed = { type: "oauth", refresh: "rt", expires: 0 } as unknown as Parameters<
			typeof credentialSecrets
		>[0];
		expect(credentialSecrets(malformed)).toEqual(["rt"]);
		expect(exposesCredential("person@example.com", credentialSecrets(malformed))).toBe(false);
	});
});
