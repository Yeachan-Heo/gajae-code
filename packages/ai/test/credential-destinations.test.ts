import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startAuthGateway } from "../src/auth-gateway/server";
import { type AuthStorage, credentialMatchesOrigin } from "../src/auth-storage";
import { getCredentialBaseUrl } from "../src/cli";
import type { Api, Model } from "../src/types";

test("CLI login uses the storage provider's models.yml destination and rejects invalid overrides", async () => {
	const dir = await mkdtemp(join(tmpdir(), "gjc-cli-models-"));
	try {
		const file = join(dir, "models.yml");
		const destination = "https://gateway.example:8443/custom/api";
		await Bun.write(file, `providers:\n  openai-codex:\n    baseUrl: ${destination}\n`);
		expect(getCredentialBaseUrl("openai-codex-device", dir)).toBe(destination);
		await Bun.write(file, "providers:\n  openai-codex:\n    baseUrl: file:///not-http\n");
		expect(getCredentialBaseUrl("openai-codex", dir)).toBeUndefined();
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test.each([
	["", "https://chatgpt.com/backend-api"],
	["https://proxy.example/custom", "https://proxy.example/custom"],
])("gateway checks the effective Codex destination for baseUrl '%s'", async (baseUrl, expected) => {
	const model = { id: "test-model", provider: "openai-codex", api: "openai-codex-responses", baseUrl } as Model<Api>;
	const credential = { type: "api_key", key: "test-key", origin: "https://chatgpt.com" } as const;
	let checked: string | undefined;
	let validated = false;
	const storage: Pick<AuthStorage, "getApiKey"> = {
		async getApiKey(_provider, _session, options) {
			checked = options?.baseUrl;
			return credentialMatchesOrigin(credential, checked) ? credential.key : undefined;
		},
	};
	const gateway = startAuthGateway({
		bind: "127.0.0.1:0",
		providerScope: { provider: model.provider },
		bearerTokens: ["test-token"],
		version: "test",
		hasProviderCredential: () => true,
		reloadProviderCredentials: async () => {},
		validateProviderCredential: () => {
			validated = true;
			return false; // Stop before any upstream transport.
		},
		storage: storage as AuthStorage,
		resolveModel: () => model,
		listModels: () => [model],
	});
	try {
		const response = await fetch(`${gateway.url}/v1/pi/stream`, {
			method: "POST",
			headers: { Authorization: "Bearer test-token", "Content-Type": "application/json" },
			body: JSON.stringify({
				modelId: model.id,
				context: { messages: [{ role: "user", content: "hi", timestamp: 0 }] },
				stream: true,
			}),
		});
		await response.text();
		expect(response.status).toBe(401);
		expect(checked).toBe(expected);
		expect(validated).toBe(baseUrl === "");
	} finally {
		await gateway.close();
	}
});
