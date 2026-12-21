import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	clearConfigValueCache,
	isHeaderCompatibleApiKey,
	resolveApiKeyConfigValue,
	resolveConfigValue,
} from "../src/config/resolve-config-value";

test("isolates command cache entries by caller scope", async () => {
	clearConfigValueCache();
	const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-resolve-config-value-"));
	const counterPath = path.join(tempDir, "counter");
	await Bun.write(counterPath, "0");
	const command = `!count=$(cat "${counterPath}"); next=$((count + 1)); printf %s "$next" > "${counterPath}"; printf %s "$next"`;

	try {
		await expect(resolveConfigValue(command, "first-credential")).resolves.toBe("1");
		await expect(resolveConfigValue(command, "first-credential")).resolves.toBe("1");
		await expect(resolveConfigValue(command, "replacement-credential")).resolves.toBe("2");
	} finally {
		clearConfigValueCache();
		await fs.rm(tempDir, { recursive: true, force: true });
	}
});

test("resolveApiKeyConfigValue rejects header-incompatible and blank values while preserving valid !-prefixed resolved keys", async () => {
	clearConfigValueCache();
	const envName = "GJC_TEST_RESOLVE_API_KEY_ENV";
	const prev = process.env[envName];
	try {
		expect(isHeaderCompatibleApiKey("sk-ascii-123")).toBe(true);
		expect(isHeaderCompatibleApiKey("sk-latin1-\u00e9")).toBe(true);
		expect(isHeaderCompatibleApiKey("!token-valid")).toBe(true);
		expect(isHeaderCompatibleApiKey("sk-bad-\u200bzwsp")).toBe(false);
		expect(isHeaderCompatibleApiKey("sk-bad-한글")).toBe(false);
		expect(isHeaderCompatibleApiKey("sk-bad-\u0085c1")).toBe(false);
		expect(isHeaderCompatibleApiKey("sk-bad-\nline")).toBe(false);

		for (const bad of ["sk-bad-\u200bzwsp", "sk-bad-한글", "sk-bad-\u0085c1", "sk-bad-\nline", "   "]) {
			process.env[envName] = bad;
			await expect(resolveApiKeyConfigValue(envName)).resolves.toBeUndefined();
		}

		process.env[envName] = "sk-env-valid";
		await expect(resolveApiKeyConfigValue(envName)).resolves.toBe("sk-env-valid");

		// Environment-backed and command-backed credentials whose effective value starts with `!`
		// are already resolved and must not be rejected as unresolved commands.
		process.env[envName] = "!token-from-env";
		await expect(resolveApiKeyConfigValue(envName)).resolves.toBe("!token-from-env");
		await expect(resolveApiKeyConfigValue("!printf %s '!token-from-cmd'")).resolves.toBe("!token-from-cmd");
		await expect(resolveApiKeyConfigValue("!exit 1")).resolves.toBeUndefined();
		await expect(resolveApiKeyConfigValue("!printf 'sk-bad-\\342\\200\\213'")).resolves.toBeUndefined();

		delete process.env[envName];
		await expect(resolveApiKeyConfigValue("sk-literal-\u00ff")).resolves.toBe("sk-literal-\u00ff");
		await expect(resolveApiKeyConfigValue("sk-literal-\u200b")).resolves.toBeUndefined();
	} finally {
		clearConfigValueCache();
		if (prev === undefined) delete process.env[envName];
		else process.env[envName] = prev;
	}
});

test("structured API keys resolve by their bearer token only for providers whose adapters unwrap them", async () => {
	// Kiro and GitHub Copilot store `{ token, ... }` and send only `token` as the bearer.
	const formatted = JSON.stringify(
		{ token: "kiro-access-token", profileArn: "arn:aws:codewhisperer:profile/x" },
		null,
		2,
	);
	expect(formatted).toContain("\n");
	expect(isHeaderCompatibleApiKey(formatted)).toBe(false);
	for (const provider of ["kiro", "github-copilot"]) {
		await expect(resolveApiKeyConfigValue(formatted, undefined, provider)).resolves.toBe(formatted);
	}
	// Generic/custom providers send the whole value as the bearer, so a wrapper that fits only
	// by its token is rejected for them (and when no provider is known).
	await expect(resolveApiKeyConfigValue(formatted, undefined, "custom-provider")).resolves.toBeUndefined();
	await expect(resolveApiKeyConfigValue(formatted)).resolves.toBeUndefined();
	const wrapped = JSON.stringify({ token: "safe", tenant: "한글" });
	expect(isHeaderCompatibleApiKey(wrapped)).toBe(false);
	await expect(resolveApiKeyConfigValue(wrapped, undefined, "kiro")).resolves.toBe(wrapped);
	await expect(resolveApiKeyConfigValue(wrapped, undefined, "github-copilot")).resolves.toBe(wrapped);
	await expect(resolveApiKeyConfigValue(wrapped, undefined, "custom-provider")).resolves.toBeUndefined();
	expect(isHeaderCompatibleApiKey(JSON.stringify({ token: "kiro-access-token" }))).toBe(true);

	const badToken = JSON.stringify({ token: "kiro-\u200b-token" });
	await expect(resolveApiKeyConfigValue(badToken, undefined, "kiro")).resolves.toBeUndefined();
	await expect(resolveApiKeyConfigValue(badToken, undefined, "github-copilot")).resolves.toBeUndefined();
	await expect(resolveApiKeyConfigValue(badToken, undefined, "custom-provider")).resolves.toBeUndefined();
	await expect(
		resolveApiKeyConfigValue(JSON.stringify({ token: "" }, null, 2), undefined, "kiro"),
	).resolves.toBeUndefined();
	// A value that fits the header as given is never discarded for its `token` field: a custom
	// provider may use an opaque JSON key, and setup accepts it as written.
	const opaque = JSON.stringify({ token: "", tenant: "acme" });
	expect(isHeaderCompatibleApiKey(opaque)).toBe(true);
	await expect(resolveApiKeyConfigValue(opaque, undefined, "custom-provider")).resolves.toBe(opaque);
	await expect(resolveApiKeyConfigValue(opaque)).resolves.toBe(opaque);

	// JSON without a string token is an ordinary literal and keeps the literal rule.
	await expect(resolveApiKeyConfigValue('{\n"key": "x"}', undefined, "kiro")).resolves.toBeUndefined();
	await expect(resolveApiKeyConfigValue('{"key":"x"}', undefined, "custom-provider")).resolves.toBe('{"key":"x"}');
});
