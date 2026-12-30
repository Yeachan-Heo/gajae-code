import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Agent } from "@gajae-code/agent-core";
import { AuthBrokerError, startAuthBroker } from "@gajae-code/ai";
import { getProviderAuthDescriptor, listProviderAuthDescriptors } from "@gajae-code/ai/core";
import { readModelCache } from "@gajae-code/ai/model-cache";
import { createMockModel } from "@gajae-code/ai/providers/mock";
import * as transport from "@gajae-code/ai/utils/loopback-transport";
import type { ConfigFile } from "@gajae-code/coding-agent/config/config-file";
import * as fileLock from "@gajae-code/coding-agent/config/file-lock";
import { ModelRegistry, ModelsConfigFile } from "@gajae-code/coding-agent/config/model-registry";
import type { ModelProfileConfig, ModelsConfig } from "@gajae-code/coding-agent/config/models-config-schema";
import { resolveApiKeyConfigValue } from "@gajae-code/coding-agent/config/resolve-config-value";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import { AuthorizationControls } from "@gajae-code/coding-agent/sdk/authorization-controls";
import {
	PROVIDER_ENDPOINT_PROVIDERS,
	type ProviderEndpointState,
	type ProviderPresetSummary,
	ProviderSetupControls,
} from "@gajae-code/coding-agent/sdk/provider-setup-controls";
import { AgentSession } from "@gajae-code/coding-agent/session/agent-session";
import {
	AuthBrokerClient,
	AuthStorage,
	HybridAuthCredentialStore,
	RemoteAuthCredentialStore,
	SqliteAuthCredentialStore,
} from "@gajae-code/coding-agent/session/auth-storage";
import { SessionManager } from "@gajae-code/coding-agent/session/session-manager";
import { hookFetch } from "@gajae-code/utils";
import { YAML } from "bun";

const ENV_NAMES = [
	"MINIMAX_CODE_API_KEY",
	"OLLAMA_BASE_URL",
	"AZURE_OPENAI_BASE_URL",
	"AZURE_OPENAI_RESOURCE_NAME",
	"AZURE_OPENAI_API_KEY",
	"SGLANG_API_KEY",
	"SGLANG_BASE_URL",
	"LLAMA_CPP_BASE_URL",
	"VLLM_API_KEY",
	"VLLM_BASE_URL",
	"VLLM_REMOTE_KEY",
	"OMLX_BASE_URL",
	"RAPID_MLX_BASE_URL",
	"STRAY_ENV_BASE_URL",
	"LITELLM_API_KEY",
	"CLOUDFLARE_AI_GATEWAY_API_KEY",
];

/** A local server answering the OpenAI, Ollama and llama.cpp model listings. */
function modelsServer(ids: string[]) {
	const seen: string[] = [];
	const server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch(request) {
			const url = new URL(request.url);
			seen.push(`${url.pathname} ${request.headers.get("authorization") ?? "-"}`);
			if (url.pathname.endsWith("/models"))
				return Response.json({
					object: "list",
					data: ids.map(id => ({ id, object: "model", max_model_len: 4096 })),
				});
			if (url.pathname === "/api/tags") return Response.json({ models: ids.map(id => ({ name: id, model: id })) });
			if (url.pathname === "/api/show") return Response.json({ model_info: {}, capabilities: ["completion"] });
			if (url.pathname === "/props") return Response.json({});
			return new Response("{}", { status: 404 });
		},
	});
	return { server, seen, origin: `http://127.0.0.1:${server.port}`, baseUrl: `http://127.0.0.1:${server.port}/v1` };
}

describe("SDK secure-local provider setup controls", () => {
	let dir: string;
	let modelsPath: string;
	let auth: AuthStorage;
	let registry: ModelRegistry;
	let session: AgentSession;
	let controls: ProviderSetupControls;
	let refreshModes: string[];
	const savedEnv = new Map<string, string | undefined>();
	const restore: (() => void)[] = [];

	async function models(): Promise<Record<string, Record<string, unknown>>> {
		return (YAML.parse(await Bun.file(modelsPath).text()) as { providers: Record<string, Record<string, unknown>> })
			.providers;
	}

	beforeEach(async () => {
		for (const name of ENV_NAMES) {
			savedEnv.set(name, process.env[name]);
			delete process.env[name];
		}
		dir = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-sdk-provider-setup-"));
		modelsPath = path.join(dir, "models.yml");
		// The SDK session's store resolves `!command` keys the same way.
		auth = await AuthStorage.create(path.join(dir, "auth.db"), { configValueResolver: resolveApiKeyConfigValue });
		registry = new ModelRegistry(auth, modelsPath, Settings.isolated());
		session = new AgentSession({
			agent: new Agent({ initialState: { systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated(),
			modelRegistry: registry,
		});
		refreshModes = [];
		const refresh = spyOn(registry, "refresh").mockImplementation(async mode => {
			refreshModes.push(mode ?? "default");
		});
		const refreshProvider = spyOn(registry, "refreshProvider").mockImplementation(async (provider, mode) => {
			refreshModes.push(`${provider}:${mode}`);
		});
		restore.push(
			() => refresh.mockRestore(),
			() => refreshProvider.mockRestore(),
		);
		controls = new ProviderSetupControls(session);
	});

	/** The registry's real refresh; only loopback requests leave the process. */
	function useRealRefresh(): void {
		for (const cleanup of restore.splice(0).reverse()) cleanup();
		const guard = hookFetch((input, init, original) => {
			const url = new URL(input instanceof Request ? input.url : String(input));
			return url.hostname === "127.0.0.1" ? original(input, init) : new Response("offline", { status: 503 });
		});
		restore.push(() => guard[Symbol.dispose]());
	}

	afterEach(async () => {
		await controls.close();
		await session.dispose();
		for (const cleanup of restore.splice(0).reverse()) cleanup();
		auth.close();
		await fs.rm(dir, { recursive: true, force: true });
		for (const [name, value] of savedEnv) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
	});

	it("writes endpoints for exactly the catalog's endpoint providers and reports the catalog fields", async () => {
		const catalog = listProviderAuthDescriptors()
			.filter(descriptor => descriptor.methods.endpoint)
			.map(descriptor => descriptor.id);
		expect([...PROVIDER_ENDPOINT_PROVIDERS].sort()).toEqual([...catalog].sort());
		for (const provider of catalog) {
			const state = (await controls.execute("provider.endpoint.get", { provider })) as ProviderEndpointState;
			expect(state.fields).toEqual(getProviderAuthDescriptor(provider).methods.endpoint!.fields);
		}
	});

	describe("SDK credential origins", () => {
		let authorization: AuthorizationControls;
		beforeEach(() => {
			useRealRefresh();
			authorization = new AuthorizationControls(session);
		});
		afterEach(async () => {
			await authorization.close();
		});

		it.each(["vllm", "sglang"])("binds a key after saving a remote %s endpoint", async provider => {
			const origin = `https://${provider}.example.test`;
			const values = { baseUrl: `${origin}/v1` };
			expect(await controls.execute("provider.endpoint.set", { provider, values })).toMatchObject({
				saved: true,
				catalogRefreshed: false,
				catalogStatus: "unauthenticated",
				keyRequiredBeforeRequest: true,
			});
			expect((await models())[provider].auth).toBeUndefined();
			await authorization.execute("auth.apiKey.store", { provider, key: "test-key" });
			expect(auth.get(provider)).toMatchObject({ origin });
			expect(await registry.getApiKeyForProvider(provider)).toBe("test-key");
		});

		it("fails closed at startup for an originless key left by an interrupted older-version endpoint move", async () => {
			const provider = "litellm";
			const movedUrl = "https://moved.litellm.example.test/v1";
			// Older versions published the new endpoint before writing the new credential binding.
			await Bun.write(
				modelsPath,
				YAML.stringify({ providers: { [provider]: { baseUrl: movedUrl, api: "openai-completions" } } }),
			);
			await auth.set(provider, { type: "api_key", key: "sk-legacy-unbound" });
			const restarted = new ModelRegistry(auth, modelsPath, Settings.isolated(), { automaticRefresh: false });
			try {
				expect(await restarted.getApiKeyForProvider(provider)).toBeUndefined();
				// An explicit rebind at the configured origin restores resolution.
				await auth.set(provider, {
					type: "api_key",
					key: "sk-rebound",
					origin: new URL(movedUrl).origin,
				});
				expect(await restarted.getApiKeyForProvider(provider)).toBe("sk-rebound");
			} finally {
				await restarted.dispose();
			}
		});

		it("refuses a quarantined originless preset key before committing unusable auth", async () => {
			const provider = "minimax-code";
			await Bun.write(
				modelsPath,
				YAML.stringify({
					providers: {
						[provider]: {
							baseUrl: "https://api.minimax.io/v1",
							api: "openai-completions",
							credential: "store",
							models: [{ id: "MiniMax-M3" }],
						},
					},
				}),
			);
			await auth.set(provider, { type: "api_key", key: "sk-legacy-originless" });
			auth.reconcileAmbiguousLegacyCredentialOrigins([provider]);
			const presets = (await controls.execute("provider.presets.list", {})) as ProviderPresetSummary[];
			expect(presets.find(preset => preset.id === "minimax")).toMatchObject({
				configured: true,
				keyStored: false,
				needsKey: true,
			});
			await expect(
				controls.execute("provider.preset.add", { presetId: "minimax", replace: true }),
			).rejects.toMatchObject({ code: "invalid_input", message: "This preset needs an API key." });
			expect(auth.get(provider)).toEqual({ type: "api_key", key: "sk-legacy-originless" });
			expect(
				await controls.execute("provider.preset.add", {
					presetId: "minimax",
					apiKey: "sk-replacement",
					replace: true,
				}),
			).toMatchObject({
				saved: true,
				credential: "stored",
			});
			expect(auth.get(provider)).toEqual({
				type: "api_key",
				key: "sk-replacement",
				origin: "https://api.minimax.io",
			});
		});

		it("accepts an environment key when a preset's stored key is quarantined", async () => {
			const provider = "minimax-code";
			await Bun.write(
				modelsPath,
				YAML.stringify({
					providers: {
						[provider]: {
							baseUrl: "https://api.minimax.io/v1",
							api: "openai-completions",
							credential: "store",
							models: [{ id: "MiniMax-M3" }],
						},
					},
				}),
			);
			await auth.set(provider, { type: "api_key", key: "sk-legacy-originless" });
			auth.reconcileAmbiguousLegacyCredentialOrigins([provider]);
			process.env.MINIMAX_CODE_API_KEY = "sk-env-replacement";
			expect(await controls.execute("provider.preset.add", { presetId: "minimax", replace: true })).toMatchObject({
				saved: true,
				credential: "environment",
			});
			expect((await models())[provider]).toMatchObject({ apiKeyEnv: "MINIMAX_CODE_API_KEY" });
			expect(auth.listCredentialInventory(provider).every(row => row.disabled)).toBe(true);
		});

		it("distinguishes stored from configured after a confirmed move", async () => {
			const provider = "azure-openai";
			await controls.execute("provider.endpoint.set", { provider, values: { resourceName: "res-a" } });
			await authorization.execute("auth.apiKey.store", { provider, key: "test-key" });
			expect(await authorization.execute("auth.status", { provider })).toMatchObject({ configured: true });
			const move = { provider, values: { resourceName: "res-b" } };
			await expect(controls.execute("provider.endpoint.set", move)).rejects.toMatchObject({
				code: "credential_rebind_required",
			});
			await controls.execute("provider.endpoint.set", { ...move, keepStoredKey: true });
			expect(await registry.getApiKeyForProvider(provider)).toBeUndefined();
			expect(await authorization.execute("auth.status", { provider })).toMatchObject({
				configured: false,
				stored: true,
			});
		});

		it("binds a key to the address another process committed in models.yml", async () => {
			const provider = "vllm";
			const first = "https://vllm-old.example.test/v1";
			const second = "https://vllm-new.example.test/v1";
			await controls.execute("provider.endpoint.set", { provider, values: { baseUrl: first } });
			const peerAuth = await AuthStorage.create(path.join(dir, "auth.db"));
			const peerRegistry = new ModelRegistry(peerAuth, modelsPath, Settings.isolated());
			const peerRefreshProvider = spyOn(peerRegistry, "refreshProvider").mockResolvedValue(undefined);
			const peerSession = new AgentSession({
				agent: new Agent({ initialState: { systemPrompt: ["Test"], tools: [], messages: [] } }),
				sessionManager: SessionManager.inMemory(),
				settings: Settings.isolated(),
				modelRegistry: peerRegistry,
			});
			const peerAuthorization = new AuthorizationControls(peerSession);
			try {
				expect(peerRegistry.getCredentialBaseUrl(provider)).toBe(first);
				await controls.execute("provider.endpoint.set", { provider, values: { baseUrl: second } });
				// The peer's in-memory registry is still stale before the store.
				expect(peerRegistry.getCredentialBaseUrl(provider)).toBe(first);
				await peerAuthorization.execute("auth.apiKey.store", { provider, key: "sk-peer-key" });
				expect(peerAuth.get(provider)).toMatchObject({
					type: "api_key",
					key: "sk-peer-key",
					origin: new URL(second).origin,
				});
				expect(peerRegistry.getCredentialBaseUrl(provider)).toBe(second);
			} finally {
				peerRefreshProvider.mockRestore();
				await peerAuthorization.close();
				await peerSession.dispose();
				await peerRegistry.dispose();
				peerAuth.close();
			}
		});

		it("retries once when models.yml is replaced with the same provider address before the write lock", async () => {
			const provider = "vllm";
			const baseUrl = "https://vllm-stable.example.test/v1";
			await controls.execute("provider.endpoint.set", { provider, values: { baseUrl } });
			const original = auth.underCredentialWriteLock.bind(auth);
			let replaced = false;
			const lock = spyOn(auth, "underCredentialWriteLock").mockImplementation(<T>(fn: () => T): T => {
				if (!replaced) {
					replaced = true;
					const document = YAML.parse(fsSync.readFileSync(modelsPath, "utf8")) as {
						providers: Record<string, Record<string, unknown>>;
					};
					document.providers[provider]!.headers = { "X-Trace": "reloaded" };
					fsSync.writeFileSync(modelsPath, YAML.stringify(document));
				}
				return original(fn);
			});
			restore.push(() => lock.mockRestore());
			await authorization.execute("auth.apiKey.store", { provider, key: "sk-stable-key" });
			expect(replaced).toBe(true);
			expect(auth.get(provider)).toMatchObject({
				type: "api_key",
				key: "sk-stable-key",
				origin: new URL(baseUrl).origin,
			});
			expect((await models())[provider]?.headers).toEqual({ "X-Trace": "reloaded" });
		});

		it("refuses with busy when the provider address changes before the write lock", async () => {
			const provider = "vllm";
			const first = "https://vllm-first.example.test/v1";
			const second = "https://vllm-moved.example.test/v1";
			await controls.execute("provider.endpoint.set", { provider, values: { baseUrl: first } });
			const original = auth.underCredentialWriteLock.bind(auth);
			let replaced = false;
			const lock = spyOn(auth, "underCredentialWriteLock").mockImplementation(<T>(fn: () => T): T => {
				if (!replaced) {
					replaced = true;
					const document = YAML.parse(fsSync.readFileSync(modelsPath, "utf8")) as {
						providers: Record<string, { baseUrl?: string }>;
					};
					document.providers[provider]!.baseUrl = second;
					fsSync.writeFileSync(modelsPath, YAML.stringify(document));
				}
				return original(fn);
			});
			restore.push(() => lock.mockRestore());
			await expect(
				authorization.execute("auth.apiKey.store", { provider, key: "sk-moved-key" }),
			).rejects.toMatchObject({ code: "busy", message: "Authorization is busy" });
			expect(replaced).toBe(true);
			expect(auth.get(provider)).toBeUndefined();
		});

		it("preserves unrelated live-only model discoveries when storing a key", async () => {
			const provider = "vllm";
			await controls.execute("provider.endpoint.set", {
				provider,
				values: { baseUrl: "https://vllm-store.example.test/v1" },
			});
			const server = modelsServer(["live-only-model"]);
			try {
				const document = YAML.parse(await Bun.file(modelsPath).text()) as {
					providers: Record<string, Record<string, unknown>>;
				};
				document.providers["unrelated-live"] = {
					baseUrl: server.baseUrl,
					api: "openai-completions",
					// A secret header makes the discovery cache ineligible, so the model is live-only.
					headers: { "X-API-KEY": "non-cacheable-secret" },
					discovery: { type: "openai-models-list" },
				};
				await Bun.write(modelsPath, YAML.stringify(document));
				auth.setRuntimeApiKey("unrelated-live", "sk-unrelated");
				await registry.refreshStatic({ force: true });
				await registry.refreshProvider("unrelated-live", "online");
				expect(registry.find("unrelated-live", "live-only-model")).toBeDefined();
				expect(registry.getProviderDiscoveryState("unrelated-live")?.status).toBe("ok");

				await authorization.execute("auth.apiKey.store", { provider, key: "sk-vllm-key" });

				expect(registry.find("unrelated-live", "live-only-model")).toBeDefined();
				expect(registry.getProviderDiscoveryState("unrelated-live")?.status).toBe("ok");
			} finally {
				server.server.stop(true);
			}
		});

		it("does not persist a key after the authorization control retires before the credential write", async () => {
			const provider = "vllm";
			await controls.execute("provider.endpoint.set", {
				provider,
				values: { baseUrl: "https://vllm-retire.example.test/v1" },
			});
			const original = auth.underCredentialWriteLock.bind(auth);
			const lock = spyOn(auth, "underCredentialWriteLock").mockImplementation(<T>(fn: () => T): T => {
				void authorization.close();
				return original(fn);
			});
			restore.push(() => lock.mockRestore());
			await expect(
				authorization.execute("auth.apiKey.store", { provider, key: "sk-retired-key" }),
			).rejects.toThrow();
			expect(auth.get(provider)).toBeUndefined();
		});

		it("preserves unrelated selector cooldowns when a key is rejected", async () => {
			await controls.execute("provider.endpoint.set", {
				provider: "vllm",
				values: { baseUrl: "https://vllm-cooldown.example.test/v1" },
			});
			const until = Date.now() + 60_000;
			registry.openSelectorCircuit("vllm/cooled-model", 60_000, 60_000);
			registry.suppressSelector("vllm/suppressed-model", until);
			using _fetch = hookFetch(() => new Response("unauthorized", { status: 401 }));
			await expect(
				authorization.execute("auth.apiKey.store", { provider: "deepseek", key: "sk-rejected-key" }),
			).rejects.toMatchObject({ code: "invalid_key" });
			expect(registry.isSelectorCircuitOpen("vllm/cooled-model")).toBe(true);
			expect(registry.isSelectorSuppressed("vllm/suppressed-model")).toBe(true);
		});

		it("requires a destination for key storage", async () => {
			const provider = "azure-openai";
			const error = { code: "credential_origin_required" };
			await expect(authorization.execute("auth.apiKey.store", { provider, key: "test-key" })).rejects.toMatchObject(
				error,
			);
			expect(auth.get(provider)).toBeUndefined();
		});

		it.each(["llama.cpp", "vllm", "sglang", "omlx", "rapid-mlx"])(
			"binds to the advertised %s default",
			async provider => {
				const state = (await controls.execute("provider.endpoint.get", { provider })) as ProviderEndpointState;
				expect(state.source.baseUrl).toBe("default");
				await authorization.execute("auth.apiKey.store", { provider, key: "test-key" });
				expect(auth.get(provider)).toMatchObject({ origin: new URL(state.values.baseUrl!).origin });
				expect(await registry.getApiKeyForProvider(provider)).toBe("test-key");
			},
		);
	});

	it("lists presets with endpoint, key and configuration state", async () => {
		const presets = (await controls.execute("provider.presets.list", {})) as ProviderPresetSummary[];
		expect(presets.find(preset => preset.id === "minimax")).toEqual({
			id: "minimax",
			name: "MiniMax Coding Plan",
			description: "OpenAI-compatible MiniMax Coding Plan endpoint",
			compatibility: "openai",
			baseUrl: "https://api.minimax.io/v1",
			requiresBaseUrl: false,
			needsKey: true,
			keyStored: false,
			provider: "minimax-code",
			configured: false,
			configuredBaseUrl: null,
		});
		expect(presets.find(preset => preset.id === "litellm")).toMatchObject({
			baseUrl: null,
			requiresBaseUrl: true,
			configuredBaseUrl: null,
		});
		process.env.MINIMAX_CODE_API_KEY = "env-key";
		const withEnv = (await controls.execute("provider.presets.list", {})) as ProviderPresetSummary[];
		expect(withEnv.find(preset => preset.id === "minimax")?.needsKey).toBe(false);
	});

	// A preset that takes the user's address: after a reload the client can only prefill it from here.
	it("lists the address a configured preset was saved with, without credentials or query", async () => {
		const listed = async () =>
			((await controls.execute("provider.presets.list", {})) as ProviderPresetSummary[]).find(
				preset => preset.id === "litellm",
			);
		await controls.execute("provider.preset.add", {
			presetId: "litellm",
			baseUrl: "https://gateway.example.test/litellm/v1",
			apiKey: "sk-lite",
		});
		expect(await listed()).toMatchObject({
			configured: true,
			configuredBaseUrl: "https://gateway.example.test/litellm/v1",
		});
		// Written outside gjc with userinfo and a query: only origin and path are returned.
		const document = YAML.parse(await Bun.file(modelsPath).text()) as {
			providers: Record<string, Record<string, unknown>>;
		};
		document.providers.litellm!.baseUrl = "https://user:secret@gateway.example.test/litellm/v1?key=secret";
		await Bun.write(modelsPath, YAML.stringify(document));
		const entry = await listed();
		expect(entry?.configuredBaseUrl).toBe("https://gateway.example.test/litellm/v1");
		expect(JSON.stringify(entry)).not.toContain("secret");
	});

	it("adds a preset with a pasted key as a stored credential", async () => {
		const key = "sk-minimax-pasted-secret";
		const saved = await controls.execute("provider.preset.add", { presetId: "minimax", apiKey: key });
		expect(saved).toEqual({ provider: "minimax-code", saved: true, credential: "stored", catalogRefreshed: true });
		// Config reloaded, then the changed provider fetched now.
		expect(refreshModes).toEqual(["offline", "minimax-code:online"]);
		const entry = (await models())["minimax-code"]!;
		expect(entry).toMatchObject({
			baseUrl: "https://api.minimax.io/v1",
			api: "openai-completions",
			credential: "store",
			models: [{ id: "MiniMax-M3" }],
		});
		expect(entry.apiKeyEnv).toBeUndefined();
		expect(auth.get("minimax-code")).toEqual({ type: "api_key", key, origin: "https://api.minimax.io" });
		const presets = (await controls.execute("provider.presets.list", {})) as ProviderPresetSummary[];
		expect(presets.find(preset => preset.id === "minimax")).toMatchObject({
			configured: true,
			needsKey: false,
			keyStored: true,
		});
		await expect(controls.execute("provider.preset.add", { presetId: "minimax", apiKey: key })).rejects.toMatchObject(
			{
				code: "already_exists",
			},
		);
		expect(
			await controls.execute("provider.preset.add", { presetId: "minimax", apiKey: "sk-next", replace: true }),
		).toMatchObject({ saved: true });
		const replacement = { type: "api_key", key: "sk-next", origin: "https://api.minimax.io" } as const;
		expect(auth.get("minimax-code")).toEqual(replacement);
		// Replacing without a new key keeps the stored key, whatever the environment says.
		process.env.MINIMAX_CODE_API_KEY = "env-key";
		expect(await controls.execute("provider.preset.add", { presetId: "minimax", replace: true })).toMatchObject({
			saved: true,
			credential: "stored",
		});
		expect((await models())["minimax-code"]).toMatchObject({ credential: "store" });
		expect(auth.get("minimax-code")).toEqual(replacement);
	});

	it("leaves every stored key row untouched when a preset keeps them", async () => {
		await auth.set("minimax-code", [
			{ type: "api_key", key: "sk-first" },
			{ type: "api_key", key: "sk-second" },
		]);
		const rows = () =>
			auth
				.listCredentialInventory("minimax-code")
				.map(row => row.id)
				.sort();
		const before = rows();
		expect(before).toHaveLength(2);
		await controls.execute("provider.preset.add", { presetId: "minimax" });
		expect(rows()).toEqual(before);
		expect((await models())["minimax-code"]).toMatchObject({ credential: "store" });
	});

	it("refuses a pasted key when a sign-in lands after the early check, leaving models.yml and the sign-in", async () => {
		// Another session (its own models.yml, the same credential database) signs in while this add
		// is past its signed_in_accounts check; this store's in-memory view never sees the row.
		const peer = await AuthStorage.create(path.join(dir, "auth.db"));
		restore.push(() => peer.close());
		const originalReload = auth.reload.bind(auth);
		const reload = spyOn(auth, "reload").mockImplementationOnce(async () => {
			await originalReload();
			await peer.set("minimax-code", {
				type: "oauth",
				access: "peer-access",
				refresh: "peer-refresh",
				expires: Date.now() + 3_600_000,
			});
		});
		restore.push(() => reload.mockRestore());
		await expect(
			controls.execute("provider.preset.add", { presetId: "minimax", apiKey: "sk-pasted-over-sign-in" }),
		).rejects.toMatchObject({ code: "signed_in_accounts" });
		expect(reload).toHaveBeenCalled();
		expect(await Bun.file(modelsPath).exists()).toBe(false);
		await originalReload();
		expect(auth.listCredentialInventory("minimax-code").map(row => row.credentialKind)).toEqual(["oauth"]);
	});

	it("refuses to keep a stored key that disappeared before the commit", async () => {
		await auth.set("minimax-code", { type: "api_key", key: "sk-going" });
		const peer = await AuthStorage.create(path.join(dir, "auth.db"));
		restore.push(() => peer.close());
		const originalReload = auth.reload.bind(auth);
		const reload = spyOn(auth, "reload").mockImplementation(async () => {
			await peer.remove("minimax-code");
			await originalReload();
		});
		restore.push(() => reload.mockRestore());
		await expect(controls.execute("provider.preset.add", { presetId: "minimax" })).rejects.toMatchObject({
			code: "invalid_input",
			message: "This preset needs an API key.",
		});
		expect(await Bun.file(modelsPath).exists()).toBe(false);
	});

	it("keeps using a stored key when a preset is added without one", async () => {
		await auth.set("minimax-code", { type: "api_key", key: "sk-stored-earlier" });
		const presets = (await controls.execute("provider.presets.list", {})) as ProviderPresetSummary[];
		expect(presets.find(preset => preset.id === "minimax")).toMatchObject({ needsKey: false, keyStored: true });
		expect(await controls.execute("provider.preset.add", { presetId: "minimax" })).toMatchObject({
			credential: "stored",
		});
		expect((await models())["minimax-code"]).toMatchObject({ credential: "store" });
		expect((await models())["minimax-code"]?.apiKeyEnv).toBeUndefined();
		expect(auth.get("minimax-code")).toEqual({ type: "api_key", key: "sk-stored-earlier" });
	});

	it("counts a stored key command only when it yields a key", async () => {
		const minimax = async () =>
			((await controls.execute("provider.presets.list", {})) as ProviderPresetSummary[]).find(
				preset => preset.id === "minimax",
			);
		const resolveAll = auth.resolveStoredApiKeys.bind(auth);
		let resolutions = 0;
		const resolveSpy = spyOn(auth, "resolveStoredApiKeys").mockImplementation(async provider => {
			resolutions++;
			return resolveAll(provider);
		});
		restore.push(() => resolveSpy.mockRestore());
		for (const key of ["!true", "!exit 3"]) {
			await auth.set("minimax-code", { type: "api_key", key });
			// The query runs no command: an unresolved command key still counts as stored.
			expect(await minimax()).toMatchObject({ needsKey: false, keyStored: true });
			expect(resolutions).toBe(0);
			// The add resolves it, finds nothing, and refuses.
			await expect(controls.execute("provider.preset.add", { presetId: "minimax" })).rejects.toMatchObject({
				code: "invalid_input",
				message: "This preset needs an API key.",
			});
			expect(resolutions).toBe(1);
			resolutions = 0;
			expect(await Bun.file(modelsPath).exists()).toBe(false);
			// Once known to yield nothing, the query reports it from the cached result.
			expect(await minimax()).toMatchObject({ needsKey: true, keyStored: false });
			expect(resolutions).toBe(0);
		}
		await auth.set("minimax-code", { type: "api_key", key: "!printf sk-from-command" });
		expect(await minimax()).toMatchObject({ needsKey: false, keyStored: true });
		expect(await controls.execute("provider.preset.add", { presetId: "minimax" })).toMatchObject({
			credential: "stored",
		});
		expect(auth.get("minimax-code")).toEqual({ type: "api_key", key: "!printf sk-from-command" });
	});

	it("requires a key or a resolvable environment variable and a base URL only for parameterized presets", async () => {
		await expect(controls.execute("provider.preset.add", { presetId: "minimax" })).rejects.toMatchObject({
			code: "invalid_input",
			message: "This preset needs an API key.",
		});
		process.env.MINIMAX_CODE_API_KEY = "env-key";
		expect(await controls.execute("provider.preset.add", { presetId: "minimax" })).toMatchObject({
			credential: "environment",
		});
		expect((await models())["minimax-code"]).toMatchObject({ apiKeyEnv: "MINIMAX_CODE_API_KEY" });
		await expect(controls.execute("provider.preset.add", { presetId: "litellm", apiKey: "k" })).rejects.toMatchObject(
			{
				message: "This preset needs your server's address.",
			},
		);
		await expect(
			controls.execute("provider.preset.add", { presetId: "minimax", baseUrl: "https://x.test/v1", replace: true }),
		).rejects.toMatchObject({ message: "This preset uses a fixed address." });
		await controls.execute("provider.preset.add", {
			presetId: "litellm",
			apiKey: "k",
			baseUrl: "https://litellm.example.test/v1",
		});
		expect((await models()).litellm).toMatchObject({
			baseUrl: "https://litellm.example.test/v1",
			credential: "store",
			discovery: { type: "openai-models-list" },
		});
	});

	it("adds OpenAI- and Anthropic-compatible custom providers", async () => {
		await controls.execute("provider.custom.add", {
			id: "my-gateway",
			compatibility: "openai",
			baseUrl: "https://gateway.example.test/v1",
			apiKey: "sk-openai-compat",
			models: ["gpt-x", "gpt-y"],
		});
		await controls.execute("provider.custom.add", {
			id: "my-claude",
			compatibility: "anthropic",
			baseUrl: "https://claude.example.test",
			apiKey: "sk-anthropic-compat",
			models: ["claude-x"],
		});
		const providers = await models();
		expect(providers["my-gateway"]).toEqual({
			baseUrl: "https://gateway.example.test/v1",
			api: "openai-responses",
			auth: "apiKey",
			models: [{ id: "gpt-x" }, { id: "gpt-y" }],
			credential: "store",
		});
		expect(providers["my-claude"]).toMatchObject({ api: "anthropic-messages", models: [{ id: "claude-x" }] });
		expect(auth.get("my-gateway")).toEqual({
			type: "api_key",
			key: "sk-openai-compat",
			origin: "https://gateway.example.test",
		});
		expect(auth.get("my-claude")).toEqual({
			type: "api_key",
			key: "sk-anthropic-compat",
			origin: "https://claude.example.test",
		});
	});

	it("sends every loopback probe and catalog refresh bearer directly, never through an environment proxy", async () => {
		const custom = modelsServer(["direct-custom-model"]);
		const vllm = modelsServer(["direct-vllm-model"]);
		const proxied: string[] = [];
		const proxy = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			fetch(request) {
				proxied.push(`${request.url} ${request.headers.get("authorization") ?? "-"}`);
				return new Response("{}", { status: 502 });
			},
		});
		try {
			const proxyUrl = `http://127.0.0.1:${proxy.port}`;
			const proxyEnv: Record<string, string> = { NO_PROXY: "", no_proxy: "" };
			// Bun's fetch sends loopback requests through these, as a project `.env` could declare.
			for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"]) {
				proxyEnv[name] = proxyUrl;
				proxyEnv[name.toLowerCase()] = proxyUrl;
			}
			const child = Bun.spawn(
				[
					"bun",
					path.join(import.meta.dir, "fixtures", "provider-setup-proxy-probe.ts"),
					path.join(dir, "child"),
					custom.baseUrl,
					vllm.baseUrl,
				],
				{
					env: { ...process.env, GJC_CODING_AGENT_DIR: path.join(dir, "child-agent"), ...proxyEnv },
					stdout: "pipe",
					stderr: "pipe",
				},
			);
			const [output, stderr, exitCode] = await Promise.all([
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
				child.exited,
			]);
			expect({ exitCode, stderr: exitCode === 0 ? "" : stderr }).toEqual({ exitCode: 0, stderr: "" });
			expect(JSON.parse(output)).toEqual({
				added: { provider: "proxy-probe-custom", saved: true, credential: "stored", catalogRefreshed: true },
				moved: { provider: "vllm", saved: true, catalogRefreshed: true },
				custom: ["direct-custom-model"],
				vllm: ["direct-vllm-model"],
			});
			// The pre-write probe and the post-write refresh both reached the target with the bearer...
			expect(custom.seen).toEqual(["/v1/models Bearer sk-custom-bearer", "/v1/models Bearer sk-custom-bearer"]);
			expect(vllm.seen).toEqual(["/v1/models Bearer sk-vllm-bearer"]);
			// ...and the proxy received nothing.
			expect(proxied).toEqual([]);
		} finally {
			custom.server.stop(true);
			vllm.server.stop(true);
			proxy.stop(true);
		}
	}, 60_000);

	it("probes discovery before writing and reports a failed probe without endpoint or key text", async () => {
		const live = modelsServer(["live-a"]);
		const empty = modelsServer([]);
		try {
			await controls.execute("provider.custom.add", {
				id: "local-live",
				compatibility: "openai",
				baseUrl: live.baseUrl,
				apiKey: "sk-live-secret",
				discover: true,
			});
			expect(live.seen).toEqual(["/v1/models Bearer sk-live-secret"]);
			expect((await models())["local-live"]).toMatchObject({ discovery: { type: "openai-models-list" } });
			const secret = "sk-empty-endpoint-secret";
			const failure = await controls
				.execute("provider.custom.add", {
					id: "local-empty",
					compatibility: "openai",
					baseUrl: empty.baseUrl,
					apiKey: secret,
					discover: true,
				})
				.catch((error: unknown) => error);
			expect(failure).toMatchObject({
				code: "discovery_failed",
				message: "The endpoint did not return a usable model list.",
			});
			expect(JSON.stringify(failure) + String(failure)).not.toContain(secret);
			expect(String(failure)).not.toContain(String(empty.server.port));
			expect((await models())["local-empty"]).toBeUndefined();
			expect(auth.get("local-empty")).toBeUndefined();
		} finally {
			live.server.stop(true);
			empty.server.stop(true);
		}
	});

	it("refuses unsafe custom input before any write", async () => {
		const base = { id: "custom-one", compatibility: "openai", apiKey: "sk-x", models: ["m"] };
		for (const [input, message] of [
			[{ ...base, baseUrl: "http://203.0.113.9/v1" }, "The address must use https unless it is on this computer."],
			[{ ...base, baseUrl: "https://user:pw@example.test/v1" }, "without a user name or password"],
			[{ ...base, baseUrl: "https://example.test/v1#" }, "Remove the # part from the address."],
			[{ ...base, baseUrl: "https://example.test/v1#frag" }, "Remove the # part from the address."],
			[{ ...base, baseUrl: "https://example.test/v1", apiKey: "!cat ~/.ssh/id_rsa" }, "The API key is malformed."],
			[
				{ ...base, baseUrl: "https://example.test/v1", id: "openai" },
				"Choose an id that is not a built-in provider.",
			],
			[
				{ ...base, baseUrl: "https://example.test/v1", id: "minimax-code" },
				"Choose an id that is not a built-in provider.",
			],
			// Discovery-only local providers are known only to the auth catalog.
			[{ ...base, baseUrl: "https://example.test/v1", id: "omlx" }, "Choose an id that is not a built-in provider."],
			[
				{ ...base, baseUrl: "https://example.test/v1", id: "llama.cpp" },
				"Choose an id that is not a built-in provider.",
			],
			[
				{ ...base, baseUrl: "https://example.test/v1", models: [] },
				"Give at least one model id or enable discovery.",
			],
			[
				{ ...base, baseUrl: "https://example.test/v1", compatibility: "anthropic", discover: true },
				"Model discovery needs an OpenAI-compatible provider.",
			],
			[{ ...base, baseUrl: "https://example.test/v1", name: "Label" }, "The request has an unknown field."],
		] as const) {
			const failure = await controls.execute("provider.custom.add", input).catch((error: unknown) => error);
			expect(failure).toMatchObject({ code: "invalid_input" });
			expect((failure as Error).message).toContain(message);
		}
		expect(await Bun.file(modelsPath).exists()).toBe(false);
	});

	it("reports endpoint values with models.yml, environment and default sources", async () => {
		expect(await controls.execute("provider.endpoint.get", { provider: "ollama" })).toMatchObject({
			values: { baseUrl: "http://127.0.0.1:11434" },
			source: { baseUrl: "default" },
		});
		process.env.OLLAMA_BASE_URL = "http://127.0.0.1:22222";
		expect(await controls.execute("provider.endpoint.get", { provider: "ollama" })).toMatchObject({
			values: { baseUrl: "http://127.0.0.1:22222" },
			source: { baseUrl: "env" },
		});
		await controls.execute("provider.endpoint.set", {
			provider: "ollama",
			values: { baseUrl: "http://localhost:3333" },
		});
		const state = (await controls.execute("provider.endpoint.get", { provider: "ollama" })) as ProviderEndpointState;
		expect(state.values).toEqual({ baseUrl: "http://localhost:3333" });
		expect(state.source).toEqual({ baseUrl: "models.yml" });
		expect(state.fields.map(field => field.id)).toEqual(["baseUrl"]);
		// The Azure runtime reads its environment endpoint ahead of models.yml.
		expect(
			await controls.execute("provider.endpoint.set", {
				provider: "azure-openai",
				values: { resourceName: "res-one" },
			}),
		).toEqual({ provider: "azure-openai", saved: true, catalogRefreshed: true });
		const azure = (await controls.execute("provider.endpoint.get", {
			provider: "azure-openai",
		})) as ProviderEndpointState;
		expect(azure).toMatchObject({ values: { resourceName: "res-one" }, source: { resourceName: "models.yml" } });
		// A read value writes back unchanged.
		await controls.execute("provider.endpoint.set", { provider: "azure-openai", values: azure.values });
		expect((await models())["azure-openai"]).toEqual({ baseUrl: "https://res-one.openai.azure.com/openai/v1" });
		process.env.AZURE_OPENAI_RESOURCE_NAME = "res-env";
		expect(await controls.execute("provider.endpoint.get", { provider: "azure-openai" })).toEqual(
			expect.objectContaining({ values: { resourceName: "res-env" }, source: { resourceName: "env" } }),
		);
		expect(
			await controls.execute("provider.endpoint.set", {
				provider: "azure-openai",
				values: { resourceName: "res-two" },
			}),
		).toEqual({ provider: "azure-openai", saved: true, shadowedBy: "env", catalogRefreshed: true });
		expect(await controls.execute("provider.endpoint.get", { provider: "cloudflare-ai-gateway" })).toMatchObject({
			values: {},
			source: {},
		});
	});

	for (const source of ["models.yml", "env"] as const) {
		it.each(["?", "#", "?#"])(`round-trips empty endpoint delimiters from ${source}: %s`, async suffix => {
			const provider = "ollama";
			const initial = (await controls.execute("provider.endpoint.get", { provider })) as ProviderEndpointState;
			const baseUrl = initial.values.baseUrl!;
			if (source === "env") process.env.OLLAMA_BASE_URL = baseUrl + suffix;
			else await Bun.write(modelsPath, YAML.stringify({ providers: { [provider]: { baseUrl: baseUrl + suffix } } }));

			const shown = (await controls.execute("provider.endpoint.get", { provider })) as ProviderEndpointState;
			expect(shown.source).toEqual({ baseUrl: source });
			expect(await controls.execute("provider.endpoint.set", { provider, values: shown.values })).toMatchObject({
				saved: true,
			});
			expect(shown.values).toEqual({ baseUrl });
			expect((await models())[provider]?.baseUrl).toBe(baseUrl);
		});
	}

	it.each(["?", "#", "?#", "?tenant=value", "#section"])(
		"refuses endpoint delimiters in setter input: %s",
		async suffix => {
			const provider = "ollama";
			const initial = (await controls.execute("provider.endpoint.get", { provider })) as ProviderEndpointState;
			await expect(
				controls.execute("provider.endpoint.set", {
					provider,
					values: { baseUrl: initial.values.baseUrl + suffix },
				}),
			).rejects.toMatchObject({ code: "invalid_input" });
			expect(await Bun.file(modelsPath).exists()).toBe(false);
		},
	);

	it("decomposes a Cloudflare gateway base URL with a mixed-case hostname", async () => {
		await Bun.write(
			modelsPath,
			YAML.stringify({
				providers: {
					"cloudflare-ai-gateway": {
						baseUrl: "https://Gateway.AI.Cloudflare.com/v1/Acct_1/Gw-1/anthropic",
					},
				},
			}),
		);
		expect(
			(await controls.execute("provider.endpoint.get", {
				provider: "cloudflare-ai-gateway",
			})) as ProviderEndpointState,
		).toMatchObject({ values: { accountId: "Acct_1", gatewayId: "Gw-1" } });
	});

	it.each([
		"https://Gateway.AI.Cloudflare.com/V1/Acct_1/Gw-1/anthropic",
		"https://Gateway.AI.Cloudflare.com/v1/Acct_1/Gw-1/Anthropic",
		"https://Gateway.AI.Cloudflare.com/./v1/Acct_1/Gw-1/anthropic",
		"https://Gateway.AI.Cloudflare.com/v1/Acct_1/Gw-1/x/../anthropic",
	])("keeps the Cloudflare gateway path case-sensitive: %s", async baseUrl => {
		await Bun.write(modelsPath, YAML.stringify({ providers: { "cloudflare-ai-gateway": { baseUrl } } }));
		expect(await controls.execute("provider.endpoint.get", { provider: "cloudflare-ai-gateway" })).toMatchObject({
			values: {},
			source: {},
		});
	});

	it("writes each endpoint shape the registry loader needs", async () => {
		const set = (provider: string, values: Record<string, string>) =>
			controls.execute("provider.endpoint.set", { provider, values });
		await set("azure-openai", { baseUrl: "https://custom.example.test/openai/v1" });
		await set("cloudflare-ai-gateway", { accountId: "acct_1", gatewayId: "gw-1" });
		await set("litellm", { baseUrl: "https://litellm.example.test/v1" });
		await set("lm-studio", { baseUrl: "http://127.0.0.1:4321/v1" });
		await set("ollama", { baseUrl: "http://127.0.0.1:11434" });
		await set("llama.cpp", { baseUrl: "http://127.0.0.1:8080" });
		await set("vllm", { baseUrl: "http://127.0.0.1:8000/v1" });
		await auth.set("sglang", { type: "api_key", key: "sglang-key" });
		await controls.execute("provider.endpoint.set", {
			provider: "sglang",
			values: { baseUrl: "https://sglang.example.test/v1" },
			keepStoredKey: true,
		});
		await set("omlx", { baseUrl: "http://127.0.0.1:8080/v1" });
		await set("rapid-mlx", { baseUrl: "http://localhost:8000/v1" });
		expect(await models()).toEqual({
			"azure-openai": { baseUrl: "https://custom.example.test/openai/v1" },
			"cloudflare-ai-gateway": { baseUrl: "https://gateway.ai.cloudflare.com/v1/acct_1/gw-1/anthropic" },
			litellm: { baseUrl: "https://litellm.example.test/v1" },
			"lm-studio": { baseUrl: "http://127.0.0.1:4321/v1" },
			ollama: {
				api: "openai-responses",
				discovery: { type: "ollama" },
				baseUrl: "http://127.0.0.1:11434",
				auth: "none",
			},
			"llama.cpp": {
				api: "openai-responses",
				discovery: { type: "llama.cpp" },
				baseUrl: "http://127.0.0.1:8080",
				auth: "none",
			},
			vllm: {
				api: "openai-completions",
				discovery: { type: "vllm" },
				baseUrl: "http://127.0.0.1:8000/v1",
				auth: "none",
			},
			// A resolvable key keeps credentialed discovery instead of `auth: none`.
			sglang: {
				api: "openai-completions",
				discovery: { type: "sglang" },
				baseUrl: "https://sglang.example.test/v1",
			},
			omlx: { baseUrl: "http://127.0.0.1:8080/v1" },
			"rapid-mlx": { baseUrl: "http://localhost:8000/v1" },
		});
		expect(refreshModes.every(mode => mode === "offline" || mode.endsWith(":online"))).toBe(true);
	});

	it("refuses malformed and non-loopback endpoint values", async () => {
		const cases: [string, Record<string, unknown>, string][] = [
			[
				"omlx",
				{ baseUrl: "https://omlx.example.test/v1" },
				"This provider runs on this computer; use a localhost address.",
			],
			[
				"rapid-mlx",
				{ baseUrl: "http://192.168.1.10:8000/v1" },
				"This provider runs on this computer; use a localhost address.",
			],
			["azure-openai", { baseUrl: "http://localhost:1/openai/v1" }, "The address must use https."],
			["azure-openai", { resourceName: "a", baseUrl: "https://a.openai.azure.com/openai/v1" }, "Give either"],
			["azure-openai", { resourceName: "bad name" }, "The Azure resource name is malformed."],
			["cloudflare-ai-gateway", { accountId: "a/b", gatewayId: "g" }, "The account or gateway ID is malformed."],
			["cloudflare-ai-gateway", { accountId: "a" }, "Gateway ID is required."],
			["lm-studio", { baseUrl: "not a url" }, "Enter a full address"],
			["lm-studio", { baseUrl: "http://lan.example.test:1234/v1" }, "https unless it is on this computer"],
			["lm-studio", { apiKey: "x" }, "unknown field"],
			["lm-studio", {}, "Enter the address."],
			["openai", { baseUrl: "https://example.test/v1" }, "This provider has no endpoint settings."],
		];
		for (const [provider, values, message] of cases) {
			const failure = await controls
				.execute("provider.endpoint.set", { provider, values })
				.catch((error: unknown) => error);
			expect(failure).toMatchObject({ code: "invalid_input" });
			expect((failure as Error).message).toContain(message);
		}
		expect(await Bun.file(modelsPath).exists()).toBe(false);
	});

	it("keeps unrelated models.yml content and existing entry fields", async () => {
		const original = {
			providers: {
				"my-proxy": {
					baseUrl: "https://proxy.example.test/v1",
					api: "openai-completions",
					apiKeyEnv: "PROXY_KEY",
					models: [{ id: "m1", name: "Model One" }],
				},
				ollama: { baseUrl: "http://127.0.0.1:1", headers: { "X-Trace": "1" }, api: "openai-completions" },
			},
			equivalence: { exclude: ["m1"] },
			modelBindings: { modelRoles: { default: "my-proxy/m1" } },
		};
		await Bun.write(modelsPath, YAML.stringify(original, null, 2));
		// A header may carry a credential, so moving the entry to another origin needs confirmation.
		await expect(
			controls.execute("provider.endpoint.set", { provider: "ollama", values: { baseUrl: "http://127.0.0.1:2" } }),
		).rejects.toMatchObject({ code: "credential_rebind_required" });
		await controls.execute("provider.endpoint.set", {
			provider: "ollama",
			values: { baseUrl: "http://127.0.0.1:2" },
			keepStoredKey: true,
		});
		const written = YAML.parse(await Bun.file(modelsPath).text()) as typeof original;
		expect(written.providers["my-proxy"]).toEqual(original.providers["my-proxy"]);
		expect(written.equivalence).toEqual(original.equivalence);
		expect(written.modelBindings).toEqual(original.modelBindings);
		expect((await models()).ollama).toEqual({
			baseUrl: "http://127.0.0.1:2",
			headers: { "X-Trace": "1" },
			api: "openai-completions",
			discovery: { type: "ollama" },
			auth: "none",
		});
	});

	it("never passes dependency or file text across the boundary", async () => {
		await Bun.write(modelsPath, "providers:\n  broken: [unexpected-secret-token]\n");
		for (const [operation, input] of [
			["provider.endpoint.set", { provider: "lm-studio", values: { baseUrl: "http://127.0.0.1:1/v1" } }],
			["provider.endpoint.get", { provider: "lm-studio" }],
			["provider.preset.add", { presetId: "minimax", apiKey: "sk-boundary-secret" }],
		] as const) {
			const failure = await controls.execute(operation, input).catch((error: unknown) => error);
			expect(failure).toMatchObject({
				code: "provider_setup_failed",
				message: "Provider setup failed; the provider settings were not confirmed.",
			});
			const text = `${String(failure)} ${JSON.stringify(failure)} ${(failure as Error).stack ?? ""}`;
			for (const leaked of ["unexpected-secret-token", "sk-boundary-secret", dir])
				expect(text).not.toContain(leaked);
		}
	});

	it("serializes mutations and retires with the service", async () => {
		const first = controls.execute("provider.endpoint.set", {
			provider: "lm-studio",
			values: { baseUrl: "http://127.0.0.1:1/v1" },
		});
		await expect(
			controls.execute("provider.endpoint.set", { provider: "vllm", values: { baseUrl: "http://127.0.0.1:2/v1" } }),
		).rejects.toMatchObject({ code: "busy" });
		await first;
		await controls.close();
		await expect(controls.execute("provider.presets.list", {})).rejects.toMatchObject({ code: "resource_gone" });
	});

	it("starts no online discovery when retired during the offline reload after a save", async () => {
		const inside = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		const offline = spyOn(registry, "refresh").mockImplementation(async mode => {
			refreshModes.push(mode ?? "default");
			inside.resolve();
			await gate.promise;
		});
		restore.push(() => offline.mockRestore());
		const pending = controls
			.execute("provider.endpoint.set", { provider: "ollama", values: { baseUrl: "http://127.0.0.1:3333" } })
			.catch((error: unknown) => error);
		await inside.promise;
		// Retirement closes the control (it waits for the in-flight save, so release it meanwhile).
		const closing = controls.close();
		gate.resolve();
		await closing;
		await pending;
		expect(refreshModes).toEqual(["offline"]);
	});

	it("publishes a durable save after retirement while the commit reload is gated", async () => {
		useRealRefresh();
		await Bun.write(
			modelsPath,
			YAML.stringify({
				providers: {
					ollama: {
						baseUrl: "http://127.0.0.1:11434",
						api: "openai-responses",
						auth: "none",
						models: [{ id: "old-model" }],
					},
				},
			}),
		);
		await registry.refresh("offline");
		const renamed = Promise.withResolvers<void>();
		const rename = fsSync.renameSync;
		const renameSpy = spyOn(fsSync, "renameSync").mockImplementation((from, to) => {
			const result = rename(from, to);
			if (String(to) === modelsPath) renamed.resolve();
			return result;
		});
		restore.push(() => renameSpy.mockRestore());
		const releaseHolder = await registry.reserveSavedModelRestore("provider-setup-close");
		const baseUrl = "http://127.0.0.1:39991/v1";
		const pending = controls
			.execute("provider.endpoint.set", { provider: "ollama", values: { baseUrl } })
			.catch((error: unknown) => error);
		try {
			await renamed.promise;
			const closing = controls.close();
			releaseHolder();
			await closing;
			expect(await pending).toMatchObject({ provider: "ollama", saved: true });
		} finally {
			releaseHolder();
		}
		await registry.pendingSavedModelCommit();
		expect(registry.hasPendingSavedModelCommit()).toBe(false);
		expect(registry.hasFailedSavedModelCommit()).toBe(false);
		expect(registry.find("ollama", "old-model")?.baseUrl).toBe(baseUrl);
		const releaseDispatch = registry.reserveModelDispatch();
		expect(releaseDispatch).toBeDefined();
		releaseDispatch?.();
	});

	it("asks to confirm any origin change and refuses a pasted key on a broker-backed store", async () => {
		await Bun.write(modelsPath, "providers:\n  litellm:\n    baseUrl: https://first.litellm.example.test/v1\n");
		// A snapshot-backed store, like the credential broker client: inventory answers from the last
		// snapshot until refreshSnapshot is called.
		const inner = await SqliteAuthCredentialStore.open(path.join(dir, "auth.db"));
		let snapshot = inner.listCredentialInventory();
		const snapshotStore = new Proxy(inner, {
			get(target, key) {
				if (key === "refreshSnapshot")
					return async () => {
						snapshot = target.listCredentialInventory();
					};
				if (key === "listCredentialInventory")
					return (provider?: string) =>
						snapshot.filter(row => provider === undefined || row.provider === provider);
				const value = Reflect.get(target, key, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		const brokerAuth = new AuthStorage(snapshotStore, { configValueResolver: resolveApiKeyConfigValue });
		await brokerAuth.reload();
		const brokerRegistry = new ModelRegistry(brokerAuth, modelsPath, Settings.isolated(), {
			automaticRefresh: false,
		});
		const refresh = spyOn(brokerRegistry, "refresh").mockResolvedValue(undefined);
		const refreshProvider = spyOn(brokerRegistry, "refreshProvider").mockResolvedValue(undefined);
		restore.push(
			() => refresh.mockRestore(),
			() => refreshProvider.mockRestore(),
		);
		const brokerSession = new AgentSession({
			agent: new Agent({ initialState: { systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated(),
			modelRegistry: brokerRegistry,
		});
		const brokerControls = new ProviderSetupControls(brokerSession);
		// Another client may store a key at any time; this client's snapshot catches up only later.
		const peer = await AuthStorage.create(path.join(dir, "auth.db"));
		expect(brokerAuth.listCredentialInventory("litellm")).toHaveLength(0);
		try {
			const before = await Bun.file(modelsPath).text();
			const second = { provider: "litellm", values: { baseUrl: "https://second.litellm.example.test/v1" } };
			// No key is visible, yet an origin change needs confirmation...
			await expect(brokerControls.execute("provider.endpoint.set", second)).rejects.toMatchObject({
				code: "credential_rebind_required",
			});
			process.env.LITELLM_API_KEY = "env-litellm";
			await expect(
				brokerControls.execute("provider.preset.add", {
					presetId: "litellm",
					baseUrl: "https://third.litellm.example.test/v1",
					replace: true,
				}),
			).rejects.toMatchObject({ code: "credential_rebind_required" });
			// ...and a pasted key is refused before anything is written.
			await expect(
				brokerControls.execute("provider.preset.add", {
					presetId: "litellm",
					baseUrl: "https://first.litellm.example.test/v1",
					apiKey: "sk-pasted",
					replace: true,
				}),
			).rejects.toMatchObject({ code: "unavailable" });
			expect(await Bun.file(modelsPath).text()).toBe(before);
			await peer.set("litellm", { type: "api_key", key: "sk-peer" });
			// A confirmed change saves; the key stays where the caller said it may be used.
			expect(
				await brokerControls.execute("provider.endpoint.set", { ...second, keepStoredKey: true }),
			).toMatchObject({ saved: true });
		} finally {
			await brokerControls.close();
			await brokerSession.dispose();
			peer.close();
			brokerAuth.close();
		}
	});

	it("holds a broker origin guard across an endpoint move and rejects a concurrent originless upload", async () => {
		const oldUrl = "https://old.guarded.litellm.example.test/v1";
		const newUrl = "https://new.guarded.litellm.example.test/v1";
		await Bun.write(
			modelsPath,
			YAML.stringify({ providers: { litellm: { baseUrl: oldUrl, api: "openai-responses" } } }),
		);
		const serverStore = await SqliteAuthCredentialStore.open(path.join(dir, "broker-auth.db"));
		const serverStorage = new AuthStorage(serverStore);
		await serverStorage.reload();
		await serverStorage.set("litellm", { type: "api_key", key: "sk-legacy-broker" });
		const handle = startAuthBroker({
			storage: serverStorage,
			bind: "127.0.0.1:0",
			bearerTokens: ["guard-token"],
			disableRefresher: true,
		});
		const brokerClient = new AuthBrokerClient({ url: handle.url, token: "guard-token" });
		const snapshot = await brokerClient.fetchSnapshot();
		if (snapshot.status !== 200) throw new Error("expected snapshot");
		const remoteStore = new RemoteAuthCredentialStore({
			client: brokerClient,
			initialSnapshot: snapshot.snapshot,
			streamSnapshots: false,
		});
		// Production SDK broker sessions wrap the remote store in HybridAuthCredentialStore.
		const hybridStore = new HybridAuthCredentialStore({
			broker: remoteStore,
			localPath: path.join(dir, "hybrid-agent.db"),
		});
		const brokerAuth = new AuthStorage(hybridStore);
		await brokerAuth.reload();
		const brokerRegistry = new ModelRegistry(brokerAuth, modelsPath, Settings.isolated(), {
			automaticRefresh: false,
		});
		const refresh = spyOn(brokerRegistry, "refresh").mockResolvedValue(undefined);
		const refreshProvider = spyOn(brokerRegistry, "refreshProvider").mockResolvedValue(undefined);
		const brokerSession = new AgentSession({
			agent: new Agent({ initialState: { systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated(),
			modelRegistry: brokerRegistry,
		});
		const brokerControls = new ProviderSetupControls(brokerSession);
		const originalBegin = brokerAuth.beginCredentialOriginTransition.bind(brokerAuth);
		let raceRejected = false;
		const begin = spyOn(brokerAuth, "beginCredentialOriginTransition").mockImplementation(
			async (provider, baseUrl) => {
				const transition = await originalBegin(provider, baseUrl);
				await expect(
					new AuthBrokerClient({ url: handle.url, token: "guard-token" }).uploadCredential(provider, {
						type: "api_key",
						key: "sk-originless-race",
					}),
				).rejects.toMatchObject({ status: 409 });
				raceRejected = true;
				return transition;
			},
		);
		try {
			expect(
				await brokerControls.execute("provider.endpoint.set", {
					provider: "litellm",
					values: { baseUrl: newUrl },
					keepStoredKey: true,
				}),
			).toMatchObject({ saved: true });
			expect(raceRejected).toBe(true);
			expect(serverStore.listAuthCredentials("litellm").map(row => row.credential)).toEqual([
				{ type: "api_key", key: "sk-legacy-broker", origin: new URL(oldUrl).origin },
			]);
			expect(await brokerAuth.peekApiKey("litellm", { baseUrl: newUrl })).toBeUndefined();
		} finally {
			begin.mockRestore();
			refresh.mockRestore();
			refreshProvider.mockRestore();
			await brokerControls.close();
			await brokerSession.dispose();
			await handle.close();
			brokerAuth.close();
			remoteStore.close();
			serverStorage.close();
			serverStore.close();
		}
	});

	it("maps an older broker without bind-origin to a fixed upgrade error", async () => {
		const oldUrl = "https://old.broker-upgrade.example.test/v1";
		const newUrl = "https://new.broker-upgrade.example.test/v1";
		await Bun.write(
			modelsPath,
			YAML.stringify({ providers: { litellm: { baseUrl: oldUrl, api: "openai-responses" } } }),
		);
		const serverStore = await SqliteAuthCredentialStore.open(path.join(dir, "broker-upgrade-auth.db"));
		const serverStorage = new AuthStorage(serverStore);
		await serverStorage.reload();
		await serverStorage.set("litellm", { type: "api_key", key: "sk-legacy-broker" });
		const handle = startAuthBroker({
			storage: serverStorage,
			bind: "127.0.0.1:0",
			bearerTokens: ["upgrade-token"],
			disableRefresher: true,
		});
		const brokerClient = new AuthBrokerClient({ url: handle.url, token: "upgrade-token" });
		const snapshot = await brokerClient.fetchSnapshot();
		if (snapshot.status !== 200) throw new Error("expected snapshot");
		const remoteStore = new RemoteAuthCredentialStore({
			client: brokerClient,
			initialSnapshot: snapshot.snapshot,
			streamSnapshots: false,
		});
		const brokerAuth = new AuthStorage(remoteStore);
		await brokerAuth.reload();
		const brokerRegistry = new ModelRegistry(brokerAuth, modelsPath, Settings.isolated(), {
			automaticRefresh: false,
		});
		const refresh = spyOn(brokerRegistry, "refresh").mockResolvedValue(undefined);
		const refreshProvider = spyOn(brokerRegistry, "refreshProvider").mockResolvedValue(undefined);
		const brokerSession = new AgentSession({
			agent: new Agent({ initialState: { systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated(),
			modelRegistry: brokerRegistry,
		});
		const brokerControls = new ProviderSetupControls(brokerSession);
		const bind = spyOn(brokerClient, "bindCredentialsToOriginHeld").mockRejectedValue(
			new AuthBrokerError("Auth broker request failed: 404 Not Found: arbitrary broker text", { status: 404 }),
		);
		try {
			const failure = await brokerControls
				.execute("provider.endpoint.set", {
					provider: "litellm",
					values: { baseUrl: newUrl },
					keepStoredKey: true,
				})
				.catch((error: unknown) => error);
			expect(failure).toMatchObject({
				code: "unavailable",
				message:
					"The credential broker must be upgraded before this provider's address can be changed. Upgrade and restart the auth broker, then try again.",
			});
			expect(String(failure)).not.toContain("arbitrary broker text");
		} finally {
			bind.mockRestore();
			refresh.mockRestore();
			refreshProvider.mockRestore();
			await brokerControls.close();
			await brokerSession.dispose();
			await handle.close();
			brokerAuth.close();
			remoteStore.close();
			serverStorage.close();
			serverStore.close();
		}
	});

	it("saves a pasted key when the provider's only sign-in is disabled", async () => {
		await auth.set("minimax-code", {
			type: "oauth",
			access: "oauth-access",
			refresh: "oauth-refresh",
			expires: Date.now() + 60_000,
		});
		const [row] = auth.listCredentialInventory("minimax-code");
		expect(auth.disableCredentialById(row!.id, "test")).toBe(true);
		await controls.execute("provider.preset.add", { presetId: "minimax", apiKey: "sk-after-disabled" });
		expect(auth.get("minimax-code")).toMatchObject({ type: "api_key", key: "sk-after-disabled" });
	});

	it("writes endpoints and presets for a session whose models path is relative", async () => {
		const cwd = process.cwd();
		process.chdir(dir);
		restore.push(() => process.chdir(cwd));
		const relativePath = path.join("nested", "models.yml");
		const relativeRegistry = new ModelRegistry(auth, relativePath, Settings.isolated(), { automaticRefresh: false });
		const refresh = spyOn(relativeRegistry, "refresh").mockResolvedValue(undefined);
		const refreshProvider = spyOn(relativeRegistry, "refreshProvider").mockResolvedValue(undefined);
		restore.push(
			() => refresh.mockRestore(),
			() => refreshProvider.mockRestore(),
		);
		const relativeSession = new AgentSession({
			agent: new Agent({ initialState: { systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated(),
			modelRegistry: relativeRegistry,
		});
		const relativeControls = new ProviderSetupControls(relativeSession);
		try {
			await relativeControls.execute("provider.endpoint.set", {
				provider: "ollama",
				values: { baseUrl: "http://127.0.0.1:3333" },
			});
			await relativeControls.execute("provider.preset.add", { presetId: "minimax", apiKey: "sk-relative" });
			const written = YAML.parse(await Bun.file(path.join(dir, relativePath)).text()) as {
				providers: Record<string, Record<string, unknown>>;
			};
			expect(written.providers.ollama?.baseUrl).toBe("http://127.0.0.1:3333");
			expect(written.providers["minimax-code"]?.baseUrl).toBe("https://api.minimax.io/v1");
		} finally {
			await relativeControls.close();
			await relativeSession.dispose();
		}
	});

	describe("refreshing the changed provider's catalog against its new address", () => {
		/** The shared model cache row every registry and the terminal read for this provider. */
		const cacheRow = (provider: string) => {
			const row = readModelCache(provider, 86_400_000, Date.now, path.join(dir, "models.db"));
			return row && { ids: row.dynamicModelIds, authoritative: row.authoritative };
		};
		const ids = (provider: string) =>
			registry
				.getAll()
				.filter(model => model.provider === provider)
				.map(model => model.id);

		it("refetches after an earlier failed attempt left an empty cache row", async () => {
			useRealRefresh();
			let failing = true;
			const seen: string[] = [];
			const server = Bun.serve({
				port: 0,
				hostname: "127.0.0.1",
				fetch(request) {
					seen.push(new URL(request.url).pathname);
					if (failing) return new Response("down", { status: 503 });
					return Response.json({ object: "list", data: [{ id: "late-a", object: "model" }] });
				},
			});
			const baseUrl = `http://127.0.0.1:${server.port}/v1`;
			try {
				// First attempt: listed model, the server's catalog fails, so an empty row is cached.
				await controls.execute("provider.custom.add", {
					id: "qa-late",
					compatibility: "openai",
					baseUrl,
					apiKey: "sk-late",
					models: ["listed"],
				});
				expect(cacheRow("qa-late")?.ids).toEqual([]);
				failing = false;
				seen.length = 0;
				// The retry with discovery must fetch again rather than trust that row.
				await controls.execute("provider.custom.add", {
					id: "qa-late",
					compatibility: "openai",
					baseUrl,
					apiKey: "sk-late",
					discover: true,
					replace: true,
				});
				expect(seen).toEqual(["/v1/models", "/v1/models"]);
				expect(ids("qa-late")).toEqual(["late-a"]);
				expect(cacheRow("qa-late")).toEqual({ ids: ["late-a"], authoritative: true });
			} finally {
				server.stop(true);
			}
		});

		it("reports why a catalog could not be fetched when the server is down", async () => {
			useRealRefresh();
			// Nothing listens on port 9: discovery-state providers and a descriptor-discovered one.
			for (const [provider, baseUrl] of [
				["vllm", "http://127.0.0.1:9/v1"],
				["ollama", "http://127.0.0.1:9"],
				["lm-studio", "http://127.0.0.1:9/v1"],
			] as const) {
				const saved = await controls.execute("provider.endpoint.set", { provider, values: { baseUrl } });
				expect(saved).toMatchObject({
					saved: true,
					catalogRefreshed: false,
					catalogStatus: "unreachable",
				});
				// Nothing was keyless before a request here: a failed fetch is not key prevention.
				expect(saved).not.toHaveProperty("keyRequiredBeforeRequest");
			}
		});

		// A descriptor-discovered provider keeps no discovery state: only a fetch from the address it is
		// configured with counts, not a cached list shown after a failed one.
		it("reports a descriptor provider's catalog from the fetch, not from models it already lists", async () => {
			useRealRefresh();
			const live = modelsServer(["studio-a"]);
			const empty = modelsServer([]);
			const set = (baseUrl: string) =>
				controls.execute("provider.endpoint.set", { provider: "lm-studio", values: { baseUrl } });
			try {
				expect(await set(live.baseUrl)).toMatchObject({ catalogRefreshed: true });
				expect(await set(empty.baseUrl)).toMatchObject({ catalogRefreshed: false, catalogStatus: "empty" });
				expect(await set(live.baseUrl)).toMatchObject({ catalogRefreshed: true });
				// The same address stops answering: its cached list stays, but nothing was fetched.
				live.server.stop(true);
				expect(await set(live.baseUrl)).toMatchObject({ catalogRefreshed: false, catalogStatus: "stale" });
				expect(ids("lm-studio")).toEqual(["studio-a"]);
			} finally {
				live.server.stop(true);
				empty.server.stop(true);
			}
		});

		it("custom.add with discovery", async () => {
			useRealRefresh();
			const server = modelsServer(["custom-a", "custom-b"]);
			try {
				expect(
					await controls.execute("provider.custom.add", {
						id: "qa-custom",
						compatibility: "openai",
						api: "openai-completions",
						baseUrl: server.baseUrl,
						apiKey: "sk-qa",
						discover: true,
					}),
				).toMatchObject({ catalogRefreshed: true });
				// The setup probe, then the catalog fetch.
				expect(server.seen).toEqual(["/v1/models Bearer sk-qa", "/v1/models Bearer sk-qa"]);
				expect(ids("qa-custom")).toEqual(["custom-a", "custom-b"]);
				expect(cacheRow("qa-custom")).toEqual({ ids: ["custom-a", "custom-b"], authoritative: true });
			} finally {
				server.server.stop(true);
			}
		});

		it("endpoint.set for an Ollama-shaped server, replacing an earlier failed probe", async () => {
			useRealRefresh();
			// The first address answers nothing, leaving a failed probe behind for the provider.
			await controls.execute("provider.endpoint.set", {
				provider: "ollama",
				values: { baseUrl: "http://127.0.0.1:9" },
			});
			const server = modelsServer(["llama-x"]);
			try {
				await controls.execute("provider.endpoint.set", { provider: "ollama", values: { baseUrl: server.origin } });
				expect(server.seen[0]).toBe("/api/tags -");
				expect(ids("ollama")).toEqual(["llama-x"]);
				expect(cacheRow("ollama")).toEqual({ ids: ["llama-x"], authoritative: true });
			} finally {
				server.server.stop(true);
			}
		});

		// Cloudflare AI Gateway has a bundled catalog and no discovery state: only what this gateway
		// answered counts, never the bundled rows merged into the provider's list.
		it("reports a bundled-catalog provider's refresh from the gateway's own answer", async () => {
			useRealRefresh();
			process.env.CLOUDFLARE_AI_GATEWAY_API_KEY = "sk-cf";
			let answer: "live" | "empty" | "down" = "live";
			const seen: string[] = [];
			const gateway = hookFetch((input, init, original) => {
				const url = new URL(input instanceof Request ? input.url : String(input));
				if (url.hostname !== "gateway.ai.cloudflare.com") return original(input, init);
				seen.push(url.pathname);
				if (answer === "down") return new Response("down", { status: 503 });
				const data = answer === "live" ? [{ id: "claude-gateway-live", type: "model" }] : [];
				return Response.json({ data, has_more: false });
			});
			restore.push(() => gateway[Symbol.dispose]());
			const set = () =>
				controls.execute("provider.endpoint.set", {
					provider: "cloudflare-ai-gateway",
					values: { accountId: "acct_1", gatewayId: "gw-1" },
				});
			// A custom address the bundled rows do not carry: the request's address is the evidence.
			expect(await set()).toMatchObject({ catalogRefreshed: true });
			expect(seen.at(-1)).toBe("/v1/acct_1/gw-1/anthropic/v1/models");
			// A successful empty answer is empty, though the bundled rows are still listed.
			answer = "empty";
			expect(await set()).toMatchObject({ catalogRefreshed: false, catalogStatus: "empty" });
			expect(ids("cloudflare-ai-gateway").length).toBeGreaterThan(0);
			// The same address stops answering: models are still listed, but nothing was fetched.
			answer = "down";
			expect(await set()).toMatchObject({ catalogRefreshed: false, catalogStatus: "stale" });
		});

		it("preset.add for LiteLLM fetches the gateway, not only the bundled list", async () => {
			useRealRefresh();
			process.env.LITELLM_API_KEY = "sk-lite";
			const server = modelsServer(["lite-1"]);
			try {
				// The env key would go to this address instead of the default one: confirmed, it does.
				await expect(
					controls.execute("provider.preset.add", { presetId: "litellm", baseUrl: server.baseUrl }),
				).rejects.toMatchObject({ code: "credential_rebind_required" });
				expect(server.seen).toEqual([]);
				await controls.execute("provider.preset.add", {
					presetId: "litellm",
					baseUrl: server.baseUrl,
					keepStoredKey: true,
				});
				expect(server.seen).toEqual(["/v1/models Bearer sk-lite"]);
				expect(ids("litellm")).toContain("lite-1");
				expect(cacheRow("litellm")?.ids).toEqual(["lite-1"]);
			} finally {
				server.server.stop(true);
			}
		});
	});

	it("keeps a custom provider's display name in models.yml and reports it after reload", async () => {
		await controls.execute("provider.custom.add", {
			id: "qa-chat-local",
			displayName: "QA Chat Local",
			compatibility: "openai",
			baseUrl: "https://qa.example.test/v1",
			apiKey: "sk-qa",
			models: ["m"],
		});
		expect((await models())["qa-chat-local"]).toMatchObject({ displayName: "QA Chat Local" });
		await controls.execute("provider.custom.add", {
			id: "qa-no-name",
			compatibility: "openai",
			baseUrl: "https://qa-no-name.example.test/v1",
			apiKey: "sk-qa-no-name",
			models: ["m"],
		});
		expect((await models())["qa-no-name"]).not.toHaveProperty("displayName");

		const reloaded = new ModelRegistry(auth, modelsPath, Settings.isolated(), { automaticRefresh: false });
		const refreshProvider = spyOn(reloaded, "refreshProvider").mockResolvedValue(undefined);
		const reloadedSession = new AgentSession({
			agent: new Agent({ initialState: { systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated(),
			modelRegistry: reloaded,
		});
		const authorization = new AuthorizationControls(reloadedSession);
		try {
			expect(reloaded.getProviderDisplayName("qa-chat-local")).toBe("QA Chat Local");
			expect(reloaded.getProviderDisplayName("qa-no-name")).toBeUndefined();
			const status = (await authorization.execute("auth.providers.status", {})) as Array<{
				provider: string;
				displayName: string;
			}>;
			expect(status.find(row => row.provider === "qa-chat-local")?.displayName).toBe("QA Chat Local");
			expect(status.find(row => row.provider === "qa-no-name")?.displayName).toBe("qa-no-name");
		} finally {
			refreshProvider.mockRestore();
			await authorization.close();
			await reloadedSession.dispose();
			await reloaded.dispose();
		}
	});

	it("rejects malformed custom provider display names", async () => {
		for (const displayName of [
			"",
			" padded",
			"line\nbreak",
			"\u007f",
			"\u0080",
			"\u009f",
			"a\u0085b",
			"x".repeat(121),
			`${"x".repeat(120)}😀`,
			"😀".repeat(121),
		]) {
			await expect(
				controls.execute("provider.custom.add", {
					id: "bad-display-name",
					displayName,
					compatibility: "openai",
					baseUrl: "https://bad-name.example.test/v1",
					apiKey: "sk-bad",
					models: ["m"],
				}),
			).rejects.toMatchObject({ code: "invalid_input" });
		}
		expect(await Bun.file(modelsPath).exists()).toBe(false);
	});

	it("accepts and surfaces a 120-code-point supplementary-plane display name", async () => {
		const displayName = "😀".repeat(120);
		await controls.execute("provider.custom.add", {
			id: "qa-emoji-name",
			displayName,
			compatibility: "openai",
			baseUrl: "https://qa-emoji.example.test/v1",
			apiKey: "sk-qa-emoji",
			models: ["m"],
		});
		expect((await models())["qa-emoji-name"]).toMatchObject({ displayName });

		const reloaded = new ModelRegistry(auth, modelsPath, Settings.isolated(), { automaticRefresh: false });
		try {
			expect(reloaded.getProviderDisplayName("qa-emoji-name")).toBe(displayName);
		} finally {
			await reloaded.dispose();
		}
	});

	it("keeps a chat-completions custom provider on that API through discovery", async () => {
		useRealRefresh();
		const server = modelsServer(["chat-only"]);
		try {
			await controls.execute("provider.custom.add", {
				id: "chat-gw",
				compatibility: "openai",
				api: "openai-completions",
				baseUrl: server.baseUrl,
				apiKey: "sk-chat",
				discover: true,
			});
			expect((await models())["chat-gw"]).toMatchObject({
				api: "openai-completions",
				discovery: { type: "openai-models-list" },
			});
			const discovered = registry.getAll().filter(model => model.provider === "chat-gw");
			expect(discovered.map(model => [model.id, model.api])).toEqual([["chat-only", "openai-completions"]]);
		} finally {
			server.server.stop(true);
		}
		await expect(
			controls.execute("provider.custom.add", {
				id: "bad-api",
				compatibility: "anthropic",
				api: "openai-completions",
				baseUrl: "https://bad.example.test",
				apiKey: "sk-bad",
				models: ["m"],
			}),
		).rejects.toMatchObject({ code: "invalid_input" });
	});

	it("discovers a keyless vLLM server through the written entry with the real catalog refresh", async () => {
		useRealRefresh();
		const server = modelsServer(["vllm-live"]);
		try {
			const saved = await controls.execute("provider.endpoint.set", {
				provider: "vllm",
				values: { baseUrl: server.baseUrl },
			});
			expect(saved).toEqual({ provider: "vllm", saved: true, catalogRefreshed: true });
			expect(
				registry
					.getAll()
					.filter(model => model.provider === "vllm")
					.map(model => model.id),
			).toEqual(["vllm-live"]);
			expect(server.seen).toContain("/v1/models -");
		} finally {
			server.server.stop(true);
		}
	});

	it("keeps credentialed discovery for Ollama and llama.cpp when a key is stored", async () => {
		useRealRefresh();
		for (const [provider, id] of [
			["ollama", "ollama-live"],
			["llama.cpp", "llamacpp-live"],
		] as const) {
			const server = modelsServer([id]);
			try {
				await auth.set(provider, {
					type: "api_key",
					key: `${provider}-stored-key`,
					origin: server.origin,
				});
				const saved = await controls.execute("provider.endpoint.set", {
					provider,
					values: { baseUrl: server.origin },
					keepStoredKey: true,
				});
				expect(saved).toMatchObject({ saved: true, catalogRefreshed: true });
				expect((await models())[provider]?.auth).toBeUndefined();
				expect(registry.getAll().some(model => model.provider === provider && model.id === id)).toBe(true);
				expect(server.seen.some(line => line.endsWith(`Bearer ${provider}-stored-key`))).toBe(true);
				expect(server.seen.some(line => line.endsWith(" -"))).toBe(false);
			} finally {
				server.server.stop(true);
			}
		}
	});

	it("recomputes auth: none on each write and reports it", async () => {
		const set = () =>
			controls.execute("provider.endpoint.set", { provider: "ollama", values: { baseUrl: "http://127.0.0.1:4" } });
		await set();
		expect((await models()).ollama?.auth).toBe("none");
		expect(await controls.execute("provider.endpoint.get", { provider: "ollama" })).toMatchObject({ keyless: true });
		await auth.set("ollama", { type: "api_key", key: "ollama-key-added-later" });
		await set();
		expect((await models()).ollama?.auth).toBeUndefined();
		expect(await controls.execute("provider.endpoint.get", { provider: "ollama" })).toMatchObject({ keyless: false });
		expect(await controls.execute("provider.endpoint.get", { provider: "litellm" })).not.toHaveProperty("keyless");
	});

	it("never returns userinfo or query strings from a configured or environment URL", async () => {
		await Bun.write(
			modelsPath,
			YAML.stringify({
				providers: { litellm: { baseUrl: "https://user:pw@litellm.example.test/v1?key=secret-q" } },
			}),
		);
		const state = await controls.execute("provider.endpoint.get", { provider: "litellm" });
		expect(state).toMatchObject({ values: { baseUrl: "https://litellm.example.test/v1" } });
		expect(JSON.stringify(state)).not.toMatch(/pw|secret-q/);
		process.env.OLLAMA_BASE_URL = "http://127.0.0.1:5/?token=env-secret";
		expect(await controls.execute("provider.endpoint.get", { provider: "ollama" })).toMatchObject({
			values: { baseUrl: "http://127.0.0.1:5" },
			source: { baseUrl: "env" },
		});
	});

	it("applies the runtime loopback rule", async () => {
		for (const baseUrl of ["http://[::1]:8080/v1", "http://localhost.:8080/v1", "http://127.0.0.2:8080/v1"])
			expect(
				await controls.execute("provider.endpoint.set", { provider: "omlx", values: { baseUrl } }),
			).toMatchObject({
				saved: true,
			});
		await expect(
			controls.execute("provider.endpoint.set", {
				provider: "rapid-mlx",
				values: { baseUrl: "http://app.localhost:8000/v1" },
			}),
		).rejects.toMatchObject({ code: "invalid_input" });
		// Shared onboarding validation uses the same rule, so a custom provider accepts the same hosts.
		await controls.execute("provider.custom.add", {
			id: "local-dot",
			compatibility: "openai",
			baseUrl: "http://localhost.:9/v1",
			apiKey: "sk-local",
			models: ["m"],
		});
		expect((await models())["local-dot"]).toMatchObject({ baseUrl: "http://localhost.:9/v1" });
		// Plain http on a `*.localhost` name stays accepted (as `gjc setup provider` accepted it), for
		// custom providers and endpoint providers other than oMLX/Rapid-MLX (refused above).
		await controls.execute("provider.custom.add", {
			id: "local-name",
			compatibility: "openai",
			baseUrl: "http://models.localhost:9/v1",
			apiKey: "sk-local",
			models: ["m"],
		});
		expect((await models())["local-name"]).toMatchObject({ baseUrl: "http://models.localhost:9/v1" });
		expect(
			await controls.execute("provider.endpoint.set", {
				provider: "litellm",
				values: { baseUrl: "http://proxy.localhost:4000/v1" },
			}),
		).toMatchObject({ saved: true });
		await expect(
			controls.execute("provider.endpoint.set", {
				provider: "omlx",
				values: { baseUrl: "http://models.localhost:8080/v1" },
			}),
		).rejects.toMatchObject({ code: "invalid_input" });
	});

	it.each([
		["omlx", "OMLX_BASE_URL", "http://127.0.0.1:8080/v1"],
		["rapid-mlx", "RAPID_MLX_BASE_URL", "http://localhost:8000/v1"],
	] as const)(
		"ignores non-loopback %s env endpoints and falls back to the default while keeping loopback env values",
		async (provider, envVar, defaultBaseUrl) => {
			process.env[envVar] = "http://127.0.0.1:9000/v1";
			expect(await controls.execute("provider.endpoint.get", { provider })).toMatchObject({
				values: { baseUrl: "http://127.0.0.1:9000/v1" },
				source: { baseUrl: "env" },
			});

			for (const ignored of ["http://app.localhost:9000/v1", "https://remote.example.com/v1"]) {
				process.env[envVar] = ignored;
				const fallback = (await controls.execute("provider.endpoint.get", { provider })) as ProviderEndpointState;
				expect(fallback).toMatchObject({
					values: { baseUrl: defaultBaseUrl },
					source: { baseUrl: "default" },
				});
			}

			// Writing the reported default back succeeds even while the ignored non-loopback env var stays set.
			const reported = (await controls.execute("provider.endpoint.get", { provider })) as ProviderEndpointState;
			expect(await controls.execute("provider.endpoint.set", { provider, values: reported.values })).toMatchObject({
				saved: true,
			});
			expect((await models())[provider]).toEqual({ baseUrl: defaultBaseUrl });
		},
	);

	it("saves a remote vLLM or SGLang endpoint without a key as needing one, and never writes auth: none there", async () => {
		for (const provider of ["vllm", "sglang"]) {
			const values = { baseUrl: `https://${provider}.example.test/v1` };
			expect(await controls.execute("provider.endpoint.set", { provider, values })).toMatchObject({
				saved: true,
				keyRequiredBeforeRequest: true,
			});
			expect((await models())[provider]).toEqual({
				api: "openai-completions",
				discovery: { type: provider },
				baseUrl: values.baseUrl,
			});
		}
		// An entry saved keyless on this computer loses `auth: none` when it moves away.
		await controls.execute("provider.endpoint.set", {
			provider: "sglang",
			values: { baseUrl: "http://127.0.0.1:1/v1" },
		});
		expect((await models()).sglang?.auth).toBe("none");
		await controls.execute("provider.endpoint.set", {
			provider: "sglang",
			values: { baseUrl: "https://sglang.example.test/v1" },
		});
		expect((await models()).sglang?.auth).toBeUndefined();
		await auth.set("vllm", { type: "api_key", key: "vllm-remote-key" });
		// Moving a stored key to another origin needs the caller's explicit consent.
		await expect(
			controls.execute("provider.endpoint.set", {
				provider: "vllm",
				values: { baseUrl: "https://gpu.example.test/v1" },
			}),
		).rejects.toMatchObject({ code: "credential_rebind_required" });
		// A first endpoint (no default, no models.yml entry) binds a stored key for the first time.
		for (const [provider, values] of [
			["azure-openai", { resourceName: "first-res" }],
			["cloudflare-ai-gateway", { accountId: "acct", gatewayId: "gw" }],
		] as const) {
			await auth.set(provider, { type: "api_key", key: `${provider}-key` });
			expect(await controls.execute("provider.endpoint.set", { provider, values })).toMatchObject({ saved: true });
		}
		await controls.execute("provider.endpoint.set", {
			provider: "vllm",
			values: { baseUrl: "https://gpu.example.test/v1" },
			keepStoredKey: true,
		});
		expect((await models()).vllm).toEqual({
			api: "openai-completions",
			discovery: { type: "vllm" },
			baseUrl: "https://gpu.example.test/v1",
		});
	});

	it.each([
		["vllm", "http://127.0.0.1:8000"],
		["sglang", "http://127.0.0.1:30000"],
	] as const)("uses the stored key for initial %s discovery at its default origin", async (provider, origin) => {
		for (const cleanup of restore.splice(0).reverse()) cleanup();
		const requests: string[] = [];
		const discovery = spyOn(transport, "fetchDiscovery").mockImplementation(async (input, init) => {
			const request = input instanceof Request ? input : undefined;
			const sent = new Headers(request?.headers ?? init?.headers).get("authorization");
			requests.push(`${request?.url ?? String(input)} ${sent ?? "-"}`);
			return Response.json({ data: [] });
		});
		restore.push(() => discovery.mockRestore());
		const key = `sk-${provider}-local`;
		await new AuthorizationControls(session).execute("auth.apiKey.store", { provider, key });
		expect(auth.get(provider)).toMatchObject({ origin });
		await registry.refreshProvider(provider, "online");
		expect(requests).toContain(`${origin}/v1/models Bearer ${key}`);
	});

	it("takes a remote vLLM address first and then binds a stored key to it", async () => {
		for (const cleanup of restore.splice(0).reverse()) cleanup();
		const remoteRequests: string[] = [];
		const guard = hookFetch((input, init, original) => {
			const request = input instanceof Request ? input : undefined;
			const url = new URL(request ? request.url : String(input));
			if (url.hostname === "127.0.0.1") return original(input, init);
			const sent = new Headers(request?.headers ?? init?.headers).get("authorization");
			remoteRequests.push(`${url.origin}${url.pathname} ${sent ?? "-"}`);
			return new Response("offline", { status: 503 });
		});
		restore.push(() => guard[Symbol.dispose]());
		const authorization = new AuthorizationControls(session);
		const remote = "https://gpu.example.test/v1";
		const key = "sk-vllm-remote-key";
		const store = () => authorization.execute("auth.apiKey.store", { provider: "vllm", key });
		expect(auth.get("vllm")).toBeUndefined();
		expect(
			await controls.execute("provider.endpoint.set", { provider: "vllm", values: { baseUrl: remote } }),
		).toMatchObject({ saved: true, keyRequiredBeforeRequest: true });
		expect((await models()).vllm).toEqual({
			api: "openai-completions",
			discovery: { type: "vllm" },
			baseUrl: remote,
		});
		// Needing a key and having none, the entry asks the address for nothing.
		expect(await registry.getApiKeyForProvider("vllm")).toBeUndefined();
		expect(remoteRequests).toEqual([]);
		expect(await store()).toMatchObject({ saved: true });
		expect(auth.get("vllm")).toEqual({ type: "api_key", key, origin: "https://gpu.example.test" });
		expect(await registry.getApiKeyForProvider("vllm")).toBe(key);
		expect(remoteRequests).toEqual([`https://gpu.example.test/v1/models Bearer ${key}`]);
	});

	it("reports keyRequiredBeforeRequest only while saving a remote keyless endpoint prevented its request", async () => {
		useRealRefresh();
		const remote = "https://gpu.example.test/v1";
		const requests: string[] = [];
		const guard = hookFetch((input, init, original) => {
			const request = input instanceof Request ? input : undefined;
			const url = new URL(request ? request.url : String(input));
			if (url.hostname === "127.0.0.1") return original(input, init);
			const sent = new Headers(request?.headers ?? init?.headers).get("authorization") ?? "-";
			requests.push(`${url.href} ${sent}`);
			return new Response("offline", { status: 503 });
		});
		restore.push(() => guard[Symbol.dispose]());
		const set = (extra: Record<string, unknown> = {}) =>
			controls.execute("provider.endpoint.set", { provider: "vllm", values: { baseUrl: remote }, ...extra });
		// No key resolves: the refresh cannot contact the address and says a key is required first.
		expect(await set()).toMatchObject({
			saved: true,
			catalogRefreshed: false,
			catalogStatus: "unauthenticated",
			keyRequiredBeforeRequest: true,
		});
		expect(requests).toEqual([]);
		// An unreachable refresh for the same keyless entry carries the flag too.
		const failing = spyOn(registry, "refreshProvider").mockRejectedValueOnce(new Error("offline"));
		restore.push(() => failing.mockRestore());
		expect(await set()).toMatchObject({
			saved: true,
			catalogRefreshed: false,
			catalogStatus: "unreachable",
			keyRequiredBeforeRequest: true,
		});
		// Once a key for the address is stored, the failed fetch was attempted and is not key prevention;
		// the flag is not inferred from prior saves or later credential state.
		await auth.set("vllm", { type: "api_key", key: "sk-vllm-remote", origin: "https://gpu.example.test" });
		const fetched = await set({ keepStoredKey: true });
		expect(fetched).toMatchObject({
			saved: true,
			catalogRefreshed: false,
			catalogStatus: "unreachable",
		});
		expect(fetched).not.toHaveProperty("keyRequiredBeforeRequest");
		expect(requests.some(line => line.endsWith("Bearer sk-vllm-remote"))).toBe(true);
	});

	it("does not report keyRequiredBeforeRequest when another process stores a key before the refresh", async () => {
		useRealRefresh();
		const remote = "https://gpu.example.test/v1";
		const requests: string[] = [];
		const guard = hookFetch((input, init, original) => {
			const request = input instanceof Request ? input : undefined;
			const url = new URL(request ? request.url : String(input));
			if (url.hostname === "127.0.0.1") return original(input, init);
			const sent = new Headers(request?.headers ?? init?.headers).get("authorization") ?? "-";
			requests.push(`${url.href} ${sent}`);
			return new Response("offline", { status: 503 });
		});
		restore.push(() => guard[Symbol.dispose]());
		const peer = await AuthStorage.create(path.join(dir, "auth.db"));
		restore.push(() => peer.close());
		const original = registry.refreshProvider.bind(registry);
		const refresh = spyOn(registry, "refreshProvider").mockImplementation(
			async (provider, strategy, credentialSessionId, options) => {
				await peer.set("vllm", {
					type: "api_key",
					key: "sk-peer-before-refresh",
					origin: "https://gpu.example.test",
				});
				await auth.reloadFresh();
				return original(provider, strategy, credentialSessionId, options);
			},
		);
		restore.push(() => refresh.mockRestore());
		const saved = await controls.execute("provider.endpoint.set", {
			provider: "vllm",
			values: { baseUrl: remote },
		});
		expect(saved).toMatchObject({
			saved: true,
			catalogRefreshed: false,
			catalogStatus: "unreachable",
		});
		expect(saved).not.toHaveProperty("keyRequiredBeforeRequest");
		expect(requests.some(line => line.endsWith("Bearer sk-peer-before-refresh"))).toBe(true);
	});

	it("moves a vLLM server whose key is bound to this computer, and the new address needs its own key", async () => {
		for (const cleanup of restore.splice(0).reverse()) cleanup();
		const remoteRequests: string[] = [];
		const guard = hookFetch((input, init, original) => {
			const request = input instanceof Request ? input : undefined;
			const url = new URL(request ? request.url : String(input));
			if (url.hostname === "127.0.0.1") return original(input, init);
			const sent = new Headers(request?.headers ?? init?.headers).get("authorization");
			remoteRequests.push(`${url.origin}${url.pathname} ${sent ?? "-"}`);
			return new Response("offline", { status: 503 });
		});
		restore.push(() => guard[Symbol.dispose]());
		const server = modelsServer(["vllm-local"]);
		try {
			const authorization = new AuthorizationControls(session);
			const remote = { provider: "vllm", values: { baseUrl: "https://gpu.example.test/v1" } };
			await controls.execute("provider.endpoint.set", { provider: "vllm", values: { baseUrl: server.baseUrl } });
			await authorization.execute("auth.apiKey.store", { provider: "vllm", key: "sk-vllm-local-key" });
			expect(auth.get("vllm")).toMatchObject({ origin: server.origin });
			await expect(controls.execute("provider.endpoint.set", remote)).rejects.toMatchObject({
				code: "credential_rebind_required",
			});
			expect(await controls.execute("provider.endpoint.set", { ...remote, keepStoredKey: true })).toMatchObject({
				saved: true,
			});
			expect((await models()).vllm?.auth).toBeUndefined();
			// The key saved for this computer stays bound to it, and nothing was asked of the new address.
			expect(await registry.getApiKeyForProvider("vllm")).toBeUndefined();
			expect(remoteRequests).toEqual([]);
			await authorization.execute("auth.apiKey.store", { provider: "vllm", key: "sk-vllm-remote-key" });
			expect(auth.get("vllm")).toEqual({
				type: "api_key",
				key: "sk-vllm-remote-key",
				origin: "https://gpu.example.test",
			});
			expect(await registry.getApiKeyForProvider("vllm")).toBe("sk-vllm-remote-key");
			expect(remoteRequests).toEqual(["https://gpu.example.test/v1/models Bearer sk-vllm-remote-key"]);
		} finally {
			server.server.stop(true);
		}
	});

	it("sees a key stored while the endpoint write waits for the models.yml lock", async () => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const holder = fileLock.withFileLock(modelsPath, async () => {
			entered.resolve();
			await release.promise;
		});
		await entered.promise;
		const pending = controls.execute("provider.endpoint.set", {
			provider: "vllm",
			values: { baseUrl: "http://127.0.0.1:8000/v1" },
		});
		await Bun.sleep(20);
		await auth.set("vllm", { type: "api_key", key: "stored-during-wait" });
		release.resolve();
		await holder;
		expect(await pending).toMatchObject({ saved: true });
		expect((await models()).vllm?.auth).toBeUndefined();
	});

	it("writes nothing when the service retires while a write waits for the models.yml lock", async () => {
		for (const [operation, input] of [
			["provider.endpoint.set", { provider: "lm-studio", values: { baseUrl: "http://127.0.0.1:1/v1" } }],
			["provider.preset.add", { presetId: "minimax", apiKey: "sk-after-retirement" }],
		] as const) {
			const service = new ProviderSetupControls(session);
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const holder = fileLock.withFileLock(modelsPath, async () => {
				entered.resolve();
				await release.promise;
			});
			await entered.promise;
			const pending = service.execute(operation, input).catch((error: unknown) => error);
			await Bun.sleep(20);
			// Retirement; the lock frees inside close's join window.
			const closing = service.close();
			release.resolve();
			await holder;
			await closing;
			expect(await pending).toMatchObject({ code: "resource_gone" });
			expect(await Bun.file(modelsPath).exists()).toBe(false);
		}
		expect(auth.get("minimax-code")).toBeUndefined();
	});

	it("counts a credential declaration for a remote vLLM endpoint only when a key resolves", async () => {
		const set = (extra: Record<string, unknown> = {}) =>
			controls.execute("provider.endpoint.set", {
				provider: "vllm",
				values: { baseUrl: "https://vllm.example.test/v1" },
				...extra,
			});
		for (const declaration of [{ credential: "store" }, { apiKeyEnv: "VLLM_REMOTE_KEY" }]) {
			await Bun.write(
				modelsPath,
				YAML.stringify({ providers: { vllm: { baseUrl: "http://127.0.0.1:1/v1", ...declaration } } }),
			);
			await expect(set()).rejects.toMatchObject({ code: "credential_required" });
			expect((await models()).vllm).toEqual({ baseUrl: "http://127.0.0.1:1/v1", ...declaration });
		}
		process.env.VLLM_REMOTE_KEY = "remote-key-value";
		// The entry's key now resolves and would follow it to the remote address: an explicit choice.
		await expect(set()).rejects.toMatchObject({ code: "credential_rebind_required" });
		expect(await set({ keepStoredKey: true })).toMatchObject({ saved: true });
		expect((await models()).vllm).toMatchObject({
			baseUrl: "https://vllm.example.test/v1",
			apiKeyEnv: "VLLM_REMOTE_KEY",
		});
		delete process.env.VLLM_REMOTE_KEY;
		// The runtime sends an `apiKey` with no matching env var as the literal key, whatever it looks like.
		for (const apiKey of ["sk-literal-remote", "MYKEY123"]) {
			await Bun.write(modelsPath, YAML.stringify({ providers: { vllm: { apiKey } } }));
			await expect(set()).rejects.toMatchObject({ code: "credential_rebind_required" });
			expect(await set({ keepStoredKey: true })).toMatchObject({ saved: true });
		}
	});

	it("replaces a models.yml-only custom id but never an id an extension owns", async () => {
		const add = (id: string) =>
			controls.execute("provider.custom.add", {
				id,
				compatibility: "openai",
				baseUrl: "https://custom.example.test/v1",
				apiKey: "sk-custom",
				models: ["m2"],
				replace: true,
			});
		const extensionOwned = {
			code: "invalid_input",
			message: "An extension provides this provider; change it in the extension.",
		};
		await Bun.write(
			modelsPath,
			YAML.stringify({
				providers: {
					"yml-only": {
						baseUrl: "https://old.example.test/v1",
						api: "openai-completions",
						apiKey: "k",
						models: [{ id: "m1" }],
					},
					"ext-shared": {
						baseUrl: "https://old.example.test/v1",
						api: "openai-completions",
						apiKey: "k",
						models: [{ id: "m1" }],
					},
				},
			}),
		);
		expect(await add("yml-only")).toMatchObject({ provider: "yml-only", saved: true });
		expect((await models())["yml-only"]).toMatchObject({
			baseUrl: "https://custom.example.test/v1",
			models: [{ id: "m2" }],
		});
		// Registered by an extension with no models, alone or alongside a models.yml declaration.
		registry.registerProvider("ext-endpoint", { baseUrl: "https://ext.example.test/v1" }, "test-extension");
		registry.registerProvider("ext-shared", { baseUrl: "https://ext.example.test/v1" }, "test-extension");
		expect(registry.getAll().some(model => model.provider === "ext-endpoint")).toBe(false);
		for (const id of ["ext-endpoint", "ext-shared"]) await expect(add(id)).rejects.toMatchObject(extensionOwned);
		expect((await models())["ext-shared"]).toMatchObject({ baseUrl: "https://old.example.test/v1" });
		expect((await models())["ext-endpoint"]).toBeUndefined();
		// Every other replace path refuses an extension-owned id too.
		registry.registerProvider("ollama", { baseUrl: "http://127.0.0.1:7/v1" }, "test-extension");
		registry.registerProvider("minimax-code", { baseUrl: "https://ext.example.test/v1" }, "test-extension");
		await expect(
			controls.execute("provider.endpoint.set", { provider: "ollama", values: { baseUrl: "http://127.0.0.1:8" } }),
		).rejects.toMatchObject(extensionOwned);
		await expect(
			controls.execute("provider.preset.add", { presetId: "minimax", apiKey: "sk-ext-preset" }),
		).rejects.toMatchObject(extensionOwned);
		expect((await models()).ollama).toBeUndefined();
		expect(auth.get("minimax-code")).toBeUndefined();
	});

	describe("replacing a provider with a stored key", () => {
		const replace = (baseUrl: string, apiKey: string) =>
			controls.execute("provider.custom.add", {
				id: "my-gw",
				compatibility: "openai",
				baseUrl,
				apiKey,
				models: ["m"],
				replace: true,
			});
		const currentBaseUrl = async () => (await models())["my-gw"]?.baseUrl;

		it("refuses a replacement that would move a stored key to another origin, before any write", async () => {
			await replace("https://old.example.test/v1", "sk-old");
			await expect(replace("https://new.example.test/v1", "sk-new")).rejects.toMatchObject({
				code: "credential_rebind_required",
				message:
					"This provider has a key for its current address. Confirm the address change. If the key is bound to the old address, save a key for the new address.",
			});
			expect(await currentBaseUrl()).toBe("https://old.example.test/v1");
			expect(auth.get("my-gw")).toEqual({ type: "api_key", key: "sk-old", origin: "https://old.example.test" });
			// Once the key is removed the move is a fresh binding.
			await auth.remove("my-gw");
			expect(await replace("https://new.example.test/v1", "sk-new")).toMatchObject({ saved: true });
			expect(auth.get("my-gw")).toEqual({ type: "api_key", key: "sk-new", origin: "https://new.example.test" });
		});

		it("sees a key another process stored, through a fresh reload", async () => {
			await replace("https://old.example.test/v1", "sk-old");
			await auth.remove("my-gw");
			// A second store on the same database stands in for another process; this store's snapshot is stale.
			const peer = await AuthStorage.create(path.join(dir, "auth.db"));
			restore.push(() => peer.close());
			await peer.set("my-gw", { type: "api_key", key: "sk-peer" });
			await expect(replace("https://new.example.test/v1", "sk-new")).rejects.toMatchObject({
				code: "credential_rebind_required",
			});
			expect(await currentBaseUrl()).toBe("https://old.example.test/v1");
		});

		it("pins a legacy unbound key to an implicit prior endpoint on confirmed preset replacement", async () => {
			const provider = "litellm";
			const movedUrl = "https://moved-implicit.litellm.example.test/v1";
			await Bun.write(modelsPath, YAML.stringify({ providers: { [provider]: { api: "openai-completions" } } }));
			await auth.set(provider, { type: "api_key", key: "sk-legacy-implicit" });
			expect(
				await controls.execute("provider.preset.add", {
					presetId: provider,
					baseUrl: movedUrl,
					replace: true,
					keepStoredKey: true,
				}),
			).toMatchObject({ saved: true, credential: "unavailable" });
			expect(auth.get(provider)).toEqual({
				type: "api_key",
				key: "sk-legacy-implicit",
				origin: new URL("http://localhost:4000").origin,
			});
			expect(await auth.peekApiKey(provider, { baseUrl: movedUrl })).toBeUndefined();
		});

		it("refuses a replacement whose prior endpoint cannot be resolved while a key exists", async () => {
			await Bun.write(modelsPath, YAML.stringify({ providers: { "unknown-gw": { api: "openai-completions" } } }));
			await auth.set("unknown-gw", { type: "api_key", key: "sk-legacy-unknown" });
			await expect(
				controls.execute("provider.custom.add", {
					id: "unknown-gw",
					compatibility: "openai",
					baseUrl: "https://new.unknown-gw.example.test/v1",
					apiKey: "sk-new-unknown",
					models: ["m"],
					replace: true,
				}),
			).rejects.toMatchObject({ code: "credential_rebind_required" });
		});

		it("refuses a first add that would move a stored key off the registry's endpoint", async () => {
			const rebind = { code: "credential_rebind_required" };
			// litellm's registry endpoint is localhost:4000; a stored key there must not follow to another host.
			await auth.set("litellm", { type: "api_key", key: "sk-litellm-stored" });
			for (const input of [
				{ presetId: "litellm", baseUrl: "https://other.example.test/v1" },
				{ presetId: "litellm", baseUrl: "https://other.example.test/v1", apiKey: "sk-litellm-new" },
			])
				await expect(controls.execute("provider.preset.add", input)).rejects.toMatchObject(rebind);
			// Same origin as the registry endpoint is not a move.
			expect(
				await controls.execute("provider.preset.add", { presetId: "litellm", baseUrl: "http://localhost:4000/v1" }),
			).toMatchObject({ saved: true, credential: "stored" });
			// A custom id with a stray stored key and no known endpoint was never bound to a host.
			await auth.set("stray-gw", { type: "api_key", key: "sk-stray" });
			expect(
				await controls.execute("provider.custom.add", {
					id: "stray-gw",
					compatibility: "openai",
					baseUrl: "https://stray.example.test/v1",
					apiKey: "sk-stray-new",
					models: ["m"],
				}),
			).toMatchObject({ saved: true });
			// A stray key whose endpoint the runtime knows (here its <ID>_BASE_URL) is refused like a preset.
			process.env.STRAY_ENV_BASE_URL = "https://known.example.test/v1";
			await auth.set("stray-env", { type: "api_key", key: "sk-stray-env" });
			await expect(
				controls.execute("provider.custom.add", {
					id: "stray-env",
					compatibility: "openai",
					baseUrl: "https://elsewhere.example.test/v1",
					apiKey: "sk-stray-env-new",
					models: ["m"],
				}),
			).rejects.toMatchObject(rebind);
			expect(auth.get("stray-env")).toEqual({ type: "api_key", key: "sk-stray-env" });
		});

		it("keeps a same-origin replacement a plain key replacement", async () => {
			await replace("https://same.example.test/v1", "sk-old");
			expect(await replace("https://same.example.test/v2", "sk-new")).toMatchObject({ saved: true });
			expect(auth.get("my-gw")).toEqual({ type: "api_key", key: "sk-new", origin: "https://same.example.test" });
		});
	});

	it("reports an env-backed add as unverified when the credential store cannot be read", async () => {
		process.env.MINIMAX_CODE_API_KEY = "env-key";
		// The boundary's rebind check reads the store first; only the writer's later read fails.
		const originalReload = auth.reload.bind(auth);
		let reads = 0;
		const reload = spyOn(auth, "reload").mockImplementation(async () => {
			if (++reads > 1) throw new Error("store unavailable");
			await originalReload();
		});
		restore.push(() => reload.mockRestore());
		expect(await controls.execute("provider.preset.add", { presetId: "minimax" })).toMatchObject({
			saved: true,
			credential: "unverified",
		});
	});

	it("reports environment when a stored key command yields nothing, and stored when it yields a key", async () => {
		process.env.MINIMAX_CODE_API_KEY = "env-key";
		for (const [index, key] of ["!true", "!exit 3"].entries()) {
			await auth.set("minimax-code", { type: "api_key", key });
			expect(
				await controls.execute("provider.preset.add", {
					presetId: "minimax",
					...(index > 0 ? { replace: true } : {}),
				}),
			).toMatchObject({ saved: true, credential: "environment" });
			expect((await models())["minimax-code"]).toMatchObject({ apiKeyEnv: "MINIMAX_CODE_API_KEY" });
		}
		await auth.set("minimax-code", { type: "api_key", key: "!printf minimax-key-from-command" });
		expect(await controls.execute("provider.preset.add", { presetId: "minimax", replace: true })).toMatchObject({
			saved: true,
			credential: "stored",
		});
		expect((await models())["minimax-code"]).toMatchObject({ credential: "store" });
	});

	it("reports unverified when an unresolved stored key command appears during an env-backed add", async () => {
		process.env.MINIMAX_CODE_API_KEY = "env-key";
		const peer = await AuthStorage.create(path.join(dir, "auth.db"));
		restore.push(() => peer.close());
		const originalReload = auth.reload.bind(auth);
		let reads = 0;
		const reload = spyOn(auth, "reload").mockImplementation(async () => {
			if (++reads === 2) await peer.set("minimax-code", { type: "api_key", key: "!printf peer-command-key" });
			await originalReload();
		});
		restore.push(() => reload.mockRestore());
		expect(await controls.execute("provider.preset.add", { presetId: "minimax" })).toMatchObject({
			saved: true,
			credential: "unverified",
		});
	});

	it("reports environment when a concurrent legacy key is pinned to the previous endpoint", async () => {
		process.env.LITELLM_API_KEY = "env-key";
		const oldUrl = "https://old-litellm.example.test/v1";
		const newUrl = "https://new-litellm.example.test/v1";
		// A hand-configured entry without credential: store keeps its stored row across an env replacement.
		await Bun.write(
			modelsPath,
			YAML.stringify({ providers: { litellm: { baseUrl: oldUrl, api: "openai-completions" } } }),
		);
		const peer = await AuthStorage.create(path.join(dir, "auth.db"));
		restore.push(() => peer.close());
		const originalReload = auth.reload.bind(auth);
		let reads = 0;
		const reload = spyOn(auth, "reload").mockImplementation(async () => {
			if (++reads === 1) await peer.set("litellm", { type: "api_key", key: "sk-peer-legacy" });
			await originalReload();
		});
		restore.push(() => reload.mockRestore());
		expect(
			await controls.execute("provider.preset.add", {
				presetId: "litellm",
				baseUrl: newUrl,
				replace: true,
				keepStoredKey: true,
			}),
		).toMatchObject({ saved: true, credential: "environment" });
		expect(auth.get("litellm")).toEqual({
			type: "api_key",
			key: "sk-peer-legacy",
			origin: new URL(oldUrl).origin,
		});
		expect((await models()).litellm).toMatchObject({ baseUrl: newUrl, apiKeyEnv: "LITELLM_API_KEY" });
	});

	it("refuses query strings in endpoint input and leaves a query-bearing entry alone", async () => {
		await expect(
			controls.execute("provider.endpoint.set", {
				provider: "litellm",
				values: { baseUrl: "https://litellm.example.test/v1?tenant=a" },
			}),
		).rejects.toMatchObject({ code: "invalid_input", message: "Remove the ? part from the address." });
		const original = YAML.stringify({ providers: { litellm: { baseUrl: "https://litellm.example.test/v1?key=q" } } });
		await Bun.write(modelsPath, original);
		await expect(
			controls.execute("provider.endpoint.set", {
				provider: "litellm",
				values: { baseUrl: "https://litellm.example.test/v2" },
			}),
		).rejects.toMatchObject({ code: "unsupported_endpoint" });
		expect(await Bun.file(modelsPath).text()).toBe(original);
	});

	it("treats a key kept in the models.yml entry like a stored key when the address moves", async () => {
		const litellmAt = (entry: Record<string, unknown>) =>
			Bun.write(
				modelsPath,
				YAML.stringify({ providers: { litellm: { baseUrl: "https://a.litellm.example.test/v1", ...entry } } }),
			);
		const move = (extra: Record<string, unknown> = {}) =>
			controls.execute("provider.endpoint.set", {
				provider: "litellm",
				values: { baseUrl: "https://b.litellm.example.test/v1" },
				...extra,
			});
		// A literal apiKey kept in the entry would follow it to the new origin.
		await litellmAt({ apiKey: "sk-in-entry" });
		await expect(move()).rejects.toMatchObject({ code: "credential_rebind_required" });
		expect(await move({ keepStoredKey: true })).toMatchObject({ saved: true });
		// So would an apiKeyEnv that resolves; one that is unset carries nothing.
		await litellmAt({ apiKeyEnv: "LITELLM_API_KEY" });
		process.env.LITELLM_API_KEY = "sk-from-env";
		await expect(move()).rejects.toMatchObject({ code: "credential_rebind_required" });
		delete process.env.LITELLM_API_KEY;
		expect(await move()).toMatchObject({ saved: true });
		// A keyless preset replace writes the same env reference again, so it carries that key too...
		await litellmAt({ apiKeyEnv: "LITELLM_API_KEY", api: "openai-completions" });
		process.env.LITELLM_API_KEY = "sk-from-env";
		await expect(
			controls.execute("provider.preset.add", {
				presetId: "litellm",
				baseUrl: "https://b.litellm.example.test/v1",
				replace: true,
			}),
		).rejects.toMatchObject({ code: "credential_rebind_required" });
		// ...as does a replace with a new key while that env key is set (the entry resolves it until the
		// pasted key is stored); without it, the new key is simply stored for the new address.
		const pasted = {
			presetId: "litellm",
			baseUrl: "https://b.litellm.example.test/v1",
			apiKey: "sk-new-for-b",
			replace: true,
		};
		await expect(controls.execute("provider.preset.add", pasted)).rejects.toMatchObject({
			code: "credential_rebind_required",
		});
		delete process.env.LITELLM_API_KEY;
		expect(await controls.execute("provider.preset.add", pasted)).toMatchObject({ saved: true });
	});

	it("compares a stored key's move against the endpoint in effect (Azure: env ahead of models.yml)", async () => {
		await auth.set("azure-openai", { type: "api_key", key: "sk-azure-stored" });
		await Bun.write(
			modelsPath,
			YAML.stringify({ providers: { "azure-openai": { baseUrl: "https://yml.openai.azure.com/openai/v1" } } }),
		);
		process.env.AZURE_OPENAI_BASE_URL = "https://env.openai.azure.com/openai/v1";
		// The key is in use with the env address, so writing that address down is not a move.
		expect(
			await controls.execute("provider.endpoint.set", {
				provider: "azure-openai",
				values: { baseUrl: "https://env.openai.azure.com/openai/v1" },
			}),
		).toMatchObject({ saved: true, shadowedBy: "env" });
		await expect(
			controls.execute("provider.endpoint.set", {
				provider: "azure-openai",
				values: { baseUrl: "https://other.openai.azure.com/openai/v1" },
			}),
		).rejects.toMatchObject({ code: "credential_rebind_required" });
	});

	it("does not count a stored key command that yields nothing for a vLLM endpoint", async () => {
		const local = { provider: "vllm", values: { baseUrl: "http://127.0.0.1:8000/v1" }, keepStoredKey: true };
		const remote = { provider: "vllm", values: { baseUrl: "https://gpu.example.test/v1" }, keepStoredKey: true };
		for (const key of ["!true", "!exit 3"]) {
			await auth.set("vllm", { type: "api_key", key });
			// On this computer the entry is keyless: the command's empty answer is no key.
			expect(await controls.execute("provider.endpoint.set", local)).toMatchObject({ saved: true });
			expect((await models()).vllm?.auth).toBe("none");
			// Elsewhere it is saved needing a key, never keyless.
			expect(await controls.execute("provider.endpoint.set", remote)).toMatchObject({ saved: true });
			expect((await models()).vllm?.auth).toBeUndefined();
		}
		await auth.set("vllm", { type: "api_key", key: "!printf sk-vllm-from-command", origin: "http://127.0.0.1:8000" });
		expect(await controls.execute("provider.endpoint.set", local)).toMatchObject({ saved: true });
		expect((await models()).vllm?.auth).toBeUndefined();
		expect(await controls.execute("provider.endpoint.set", remote)).toMatchObject({ saved: true });
		expect((await models()).vllm).toMatchObject({ baseUrl: "https://gpu.example.test/v1" });
		expect((await models()).vllm?.auth).toBeUndefined();
	});

	it("refuses a remote vLLM address for an entry that lists its own models and has no key", async () => {
		const original = YAML.stringify({
			providers: {
				vllm: {
					baseUrl: "http://127.0.0.1:1/v1",
					api: "openai-completions",
					auth: "none",
					models: [{ id: "m1" }],
				},
			},
		});
		await Bun.write(modelsPath, original);
		await expect(
			controls.execute("provider.endpoint.set", {
				provider: "vllm",
				values: { baseUrl: "https://gpu.example.test/v1" },
			}),
		).rejects.toMatchObject({
			code: "credential_required",
			message:
				"This provider's settings list their own models, which need a key at an address that isn't on this computer. Add a key to its settings, or remove the models from them.",
		});
		expect(await Bun.file(modelsPath).text()).toBe(original);
	});

	it("counts the provider's env key when a stored key command yields nothing, as the runtime does", async () => {
		useRealRefresh();
		const server = modelsServer(["vllm-env"]);
		try {
			await auth.set("vllm", { type: "api_key", key: "!exit 3" });
			process.env.VLLM_API_KEY = "sk-vllm-env";
			// A remote address saves...
			expect(
				await controls.execute("provider.endpoint.set", {
					provider: "vllm",
					values: { baseUrl: "https://gpu.example.test/v1" },
					keepStoredKey: true,
				}),
			).toMatchObject({ saved: true });
			// ...and a loopback one gets no auth: none, so discovery sends the env key.
			expect(
				await controls.execute("provider.endpoint.set", {
					provider: "vllm",
					values: { baseUrl: server.baseUrl },
					keepStoredKey: true,
				}),
			).toMatchObject({ saved: true, catalogRefreshed: true });
			expect((await models()).vllm?.auth).toBeUndefined();
			expect(server.seen).toContain("/v1/models Bearer sk-vllm-env");
		} finally {
			server.server.stop(true);
		}
	});

	it("asks to confirm an endpoint move when only the provider's env key or a runtime key would follow it", async () => {
		const remote = { provider: "vllm", values: { baseUrl: "https://gpu.example.test/v1" } };
		// No stored row and no models.yml key: the env key alone would go to the new origin.
		process.env.VLLM_API_KEY = "sk-vllm-env";
		await expect(controls.execute("provider.endpoint.set", remote)).rejects.toMatchObject({
			code: "credential_rebind_required",
		});
		expect(await Bun.file(modelsPath).exists()).toBe(false);
		delete process.env.VLLM_API_KEY;
		// The same for a runtime override.
		auth.setRuntimeApiKey("vllm", "sk-vllm-runtime");
		await expect(controls.execute("provider.endpoint.set", remote)).rejects.toMatchObject({
			code: "credential_rebind_required",
		});
		expect(await Bun.file(modelsPath).exists()).toBe(false);
		// Confirmed, the move saves.
		expect(await controls.execute("provider.endpoint.set", { ...remote, keepStoredKey: true })).toMatchObject({
			saved: true,
		});
		expect((await models()).vllm).toMatchObject({ baseUrl: "https://gpu.example.test/v1" });
		// Same origin, another path: not a move, no confirmation.
		expect(
			await controls.execute("provider.endpoint.set", {
				provider: "vllm",
				values: { baseUrl: "https://gpu.example.test/v2" },
			}),
		).toMatchObject({ saved: true });
	});

	it("asks to confirm a preset add that would send the env key to another origin, first add or replace", async () => {
		process.env.LITELLM_API_KEY = "sk-litellm-env";
		const a = "https://a.litellm.example.test/v1";
		const b = "https://b.litellm.example.test/v1";
		const rebind = { code: "credential_rebind_required" };
		// A first add away from the default address would send the env key there.
		await expect(controls.execute("provider.preset.add", { presetId: "litellm", baseUrl: a })).rejects.toMatchObject(
			rebind,
		);
		expect(await Bun.file(modelsPath).exists()).toBe(false);
		// At the default address it is not a move; confirmed, the add saves anywhere.
		expect(
			await controls.execute("provider.preset.add", { presetId: "litellm", baseUrl: "http://localhost:4000/v1" }),
		).toMatchObject({ saved: true, credential: "environment" });
		expect(
			await controls.execute("provider.preset.add", {
				presetId: "litellm",
				baseUrl: a,
				replace: true,
				keepStoredKey: true,
			}),
		).toMatchObject({ saved: true, credential: "environment" });
		// A keyless replace at another origin, whatever the replaced entry declared, sends the env key on.
		const before = await Bun.file(modelsPath).text();
		await expect(
			controls.execute("provider.preset.add", { presetId: "litellm", baseUrl: b, replace: true }),
		).rejects.toMatchObject(rebind);
		expect(await Bun.file(modelsPath).text()).toBe(before);
		// With a pasted key too: until that key is stored, after the commit, the entry resolves the env key.
		const pasted = { presetId: "litellm", baseUrl: b, replace: true, apiKey: "sk-litellm-pasted" };
		await expect(controls.execute("provider.preset.add", pasted)).rejects.toMatchObject(rebind);
		expect(await Bun.file(modelsPath).text()).toBe(before);
		expect(await controls.execute("provider.preset.add", { ...pasted, keepStoredKey: true })).toMatchObject({
			saved: true,
			credential: "stored",
		});
		expect(auth.get("litellm")).toEqual({ type: "api_key", key: pasted.apiKey, origin: new URL(b).origin });
		delete process.env.LITELLM_API_KEY;
		// A move confirmation is not a fresh save of the key bound to b.
		await expect(
			controls.execute("provider.preset.add", {
				presetId: "litellm",
				baseUrl: a,
				replace: true,
				keepStoredKey: true,
			}),
		).rejects.toMatchObject({ message: "This preset needs an API key." });
		expect(auth.get("litellm")).toEqual({ type: "api_key", key: pasted.apiKey, origin: new URL(b).origin });
	});

	it("counts a runtime key where a stored key command yields nothing, and moves it only with confirmation", async () => {
		await auth.set("vllm", { type: "api_key", key: "!exit 3" });
		auth.setRuntimeApiKey("vllm", "sk-vllm-runtime");
		const remote = { provider: "vllm", values: { baseUrl: "https://gpu.example.test/v1" } };
		// The runtime key outranks the failing stored one, so the remote endpoint has a key, and it moves
		// there only once confirmed...
		await expect(controls.execute("provider.endpoint.set", remote)).rejects.toMatchObject({
			code: "credential_rebind_required",
		});
		expect(await controls.execute("provider.endpoint.set", { ...remote, keepStoredKey: true })).toMatchObject({
			saved: true,
		});
		// ...and it follows even a replace with a pasted key, so that needs confirmation too.
		await controls.execute("provider.custom.add", {
			id: "rt-gw",
			compatibility: "openai",
			baseUrl: "https://old.rt.example.test/v1",
			apiKey: "sk-rt-old",
			models: ["m"],
		});
		await auth.remove("rt-gw");
		auth.setRuntimeApiKey("rt-gw", "sk-rt-runtime");
		await expect(
			controls.execute("provider.custom.add", {
				id: "rt-gw",
				compatibility: "openai",
				baseUrl: "https://new.rt.example.test/v1",
				apiKey: "sk-rt-new",
				models: ["m"],
				replace: true,
			}),
		).rejects.toMatchObject({ code: "credential_rebind_required" });
	});

	it("asks to confirm an endpoint move for an entry that sends headers or request-transform fields", async () => {
		const rebind = { code: "credential_rebind_required" };
		const move = (baseUrl: string) =>
			controls.execute("provider.endpoint.set", { provider: "litellm", values: { baseUrl } });
		for (const fields of [
			{ headers: { Authorization: "Bearer sk-in-header" } },
			{ requestTransform: { setHeaders: { Authorization: "Bearer sk-in-transform" } } },
			{ requestTransform: { extraBody: { api_key: "sk-in-body" } } },
			{ modelOverrides: { m: { requestTransform: { setHeaders: { "X-Key": "sk-in-override" } } } } },
		]) {
			await Bun.write(
				modelsPath,
				YAML.stringify({ providers: { litellm: { baseUrl: "https://a.litellm.example.test/v1", ...fields } } }),
			);
			await expect(move("https://b.litellm.example.test/v1")).rejects.toMatchObject(rebind);
			// Same origin is not a move.
			expect(await move("https://a.litellm.example.test/v2")).toMatchObject({ saved: true });
		}
	});

	it("does not move a legacy unbound stored key to a new endpoint origin", async () => {
		const oldUrl = "https://old.litellm.example.test/v1";
		const newUrl = "https://new.litellm.example.test/v1";
		await Bun.write(modelsPath, YAML.stringify({ providers: { litellm: { baseUrl: oldUrl } } }));
		await auth.set("litellm", { type: "api_key", key: "sk-legacy" });
		expect(
			await controls.execute("provider.endpoint.set", {
				provider: "litellm",
				values: { baseUrl: newUrl },
				keepStoredKey: true,
			}),
		).toMatchObject({ saved: true });
		expect(await auth.peekApiKey("litellm", { baseUrl: newUrl })).toBeUndefined();
		expect(await auth.peekApiKey("litellm", { baseUrl: oldUrl })).toBe("sk-legacy");
		expect(auth.exportSnapshot().credentials.find(row => row.provider === "litellm")?.credential.origin).toBe(
			"https://old.litellm.example.test",
		);
	});

	it("refuses a confirmed move when an originless credential appears after the pre-move bind", async () => {
		const oldUrl = "https://old.litellm.example.test/v1";
		const newUrl = "https://new.litellm.example.test/v1";
		await Bun.write(modelsPath, YAML.stringify({ providers: { litellm: { baseUrl: oldUrl } } }));
		await auth.set("litellm", { type: "api_key", key: "sk-legacy" });
		const bind = auth.bindUnboundCredentialsToOrigin.bind(auth);
		let injected = false;
		const bindSpy = spyOn(auth, "bindUnboundCredentialsToOrigin").mockImplementation(
			async (provider, baseUrl, options) => {
				const bound = await bind(provider, baseUrl, options);
				if (!injected) {
					injected = true;
					await auth.set(provider, { type: "api_key", key: "sk-concurrent" });
				}
				return bound;
			},
		);
		restore.push(() => bindSpy.mockRestore());
		await expect(
			controls.execute("provider.endpoint.set", {
				provider: "litellm",
				values: { baseUrl: newUrl },
				keepStoredKey: true,
			}),
		).rejects.toMatchObject({ code: "busy" });
		const saved = await Bun.file(modelsPath).text();
		expect(saved).toContain(oldUrl);
		expect(saved).not.toContain(newUrl);
	});

	it("pins a legacy unbound stored key to the provider default origin before a confirmed move", async () => {
		const newUrl = "https://new.litellm.example.test/v1";
		const defaultUrl = "http://localhost:4000/v1";
		await auth.set("litellm", { type: "api_key", key: "sk-legacy-default" });
		expect(
			await controls.execute("provider.endpoint.set", {
				provider: "litellm",
				values: { baseUrl: newUrl },
				keepStoredKey: true,
			}),
		).toMatchObject({ saved: true });
		expect(await auth.peekApiKey("litellm", { baseUrl: newUrl })).toBeUndefined();
		expect(await auth.peekApiKey("litellm", { baseUrl: defaultUrl })).toBe("sk-legacy-default");
		expect(auth.exportSnapshot().credentials.find(row => row.provider === "litellm")?.credential.origin).toBe(
			"http://localhost:4000",
		);
	});

	it("runs stored key commands only before the models.yml lock; a row added inside it counts as no key", async () => {
		const lockHeld = () =>
			fs.stat(`${modelsPath}.lock`).then(
				() => true,
				() => false,
			);
		const resolveAll = auth.resolveStoredApiKeys.bind(auth);
		const resolvedUnderLock: boolean[] = [];
		const resolveSpy = spyOn(auth, "resolveStoredApiKeys").mockImplementation(async provider => {
			resolvedUnderLock.push(await lockHeld());
			return resolveAll(provider);
		});
		restore.push(() => resolveSpy.mockRestore());
		await auth.set("vllm", { type: "api_key", key: "!true" });
		// A peer replaces it with a working command key just after this call took the lock.
		const peer = await AuthStorage.create(path.join(dir, "auth.db"), {
			configValueResolver: resolveApiKeyConfigValue,
		});
		restore.push(() => peer.close());
		const reload = auth.reload.bind(auth);
		const reloadSpy = spyOn(auth, "reload").mockImplementationOnce(async () => {
			await peer.set("vllm", { type: "api_key", key: "!printf sk-added-inside-the-lock" });
			await reload();
		});
		restore.push(() => reloadSpy.mockRestore());
		// The row added inside the lock counts as no key: the entry would be written keyless, and the
		// changed credentials are then caught before the commit.
		await expect(
			controls.execute("provider.endpoint.set", {
				provider: "vllm",
				values: { baseUrl: "http://127.0.0.1:8000/v1" },
				keepStoredKey: true,
			}),
		).rejects.toMatchObject({ code: "busy" });
		expect(await Bun.file(modelsPath).exists()).toBe(false);
		expect(resolvedUnderLock.length).toBeGreaterThan(0);
		expect(resolvedUnderLock.every(held => !held)).toBe(true);
	});

	it("refuses only the redacted write-back of an env address that has a query", async () => {
		// endpoint.get shows the env URL without its query; saving that back must not drop it silently.
		process.env.OLLAMA_BASE_URL = "http://127.0.0.1:11434?tenant=a";
		const shown = (await controls.execute("provider.endpoint.get", { provider: "ollama" })) as ProviderEndpointState;
		expect(shown).toMatchObject({ values: { baseUrl: "http://127.0.0.1:11434" }, source: { baseUrl: "env" } });
		await expect(
			controls.execute("provider.endpoint.set", { provider: "ollama", values: { baseUrl: shown.values.baseUrl } }),
		).rejects.toMatchObject({ code: "unsupported_endpoint" });
		expect(await Bun.file(modelsPath).exists()).toBe(false);
		// A different address is an explicit choice and may override the env one.
		expect(
			await controls.execute("provider.endpoint.set", {
				provider: "ollama",
				values: { baseUrl: "http://127.0.0.1:11500" },
			}),
		).toMatchObject({ provider: "ollama", saved: true });
		expect((await models()).ollama).toMatchObject({ baseUrl: "http://127.0.0.1:11500" });
		// Azure reads its env URL ahead of models.yml, so that one is the address in effect.
		process.env.AZURE_OPENAI_BASE_URL = "https://env.openai.azure.com/openai/v1?api-version=x";
		const azure = (await controls.execute("provider.endpoint.get", {
			provider: "azure-openai",
		})) as ProviderEndpointState;
		await expect(
			controls.execute("provider.endpoint.set", { provider: "azure-openai", values: azure.values }),
		).rejects.toMatchObject({ code: "unsupported_endpoint" });
		expect(
			await controls.execute("provider.endpoint.set", {
				provider: "azure-openai",
				values: { baseUrl: "https://next.openai.azure.com/openai/v1" },
			}),
		).toMatchObject({ provider: "azure-openai", saved: true, shadowedBy: "env" });
	});

	describe("fencing key writes with endpoint commits on the models.yml lock", () => {
		/** Hold the models.yml lock until the returned release is called. */
		async function holdLock(): Promise<() => Promise<void>> {
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const holder = fileLock.withFileLock(modelsPath, async () => {
				entered.resolve();
				await release.promise;
			});
			await entered.promise;
			return async () => {
				release.resolve();
				await holder;
			};
		}

		it("sees a key stored while an add waits for the lock and refuses the move", async () => {
			const release = await holdLock();
			// A pasted key: only the stored row that arrives while the add waits counts.
			const pending = controls
				.execute("provider.preset.add", {
					presetId: "litellm",
					baseUrl: "https://b.example.test/v1",
					apiKey: "sk-litellm-pasted",
				})
				.catch((error: unknown) => error);
			await Bun.sleep(20);
			await auth.set("litellm", { type: "api_key", key: "sk-arrived-during-wait" });
			await release();
			expect(await pending).toMatchObject({ code: "credential_rebind_required" });
			expect(await Bun.file(modelsPath).exists()).toBe(false);
		});

		/** Change credentials after the models.yml decision, while preparing the replacement file. */
		function changeCredentialsBeforeRename(change: () => void | Promise<void>): void {
			const open = fs.open;
			const tempPrefix = path.join(dir, ".models.yml.");
			let changed = false;
			const openSpy = spyOn(fs, "open").mockImplementation(async (file, ...rest) => {
				if (!changed && String(file).startsWith(tempPrefix) && String(file).endsWith(".tmp")) {
					changed = true;
					await change();
				}
				return open(file, ...rest);
			});
			restore.push(() => openSpy.mockRestore());
		}

		it("refuses an endpoint move when a key is stored after its check and before the rename", async () => {
			// Without a concurrent key the move saves...
			const first = "https://first.litellm.example.test/v1";
			expect(
				await controls.execute("provider.endpoint.set", { provider: "litellm", values: { baseUrl: first } }),
			).toMatchObject({ saved: true });
			const before = await Bun.file(modelsPath).text();
			// ...but a key landing between the decision and the commit refuses it, leaving models.yml as it was.
			changeCredentialsBeforeRename(() => auth.set("litellm", { type: "api_key", key: "sk-arrived-before-rename" }));
			await expect(
				controls.execute("provider.endpoint.set", {
					provider: "litellm",
					values: { baseUrl: "https://second.litellm.example.test/v1" },
				}),
			).rejects.toMatchObject({ code: "credential_rebind_required" });
			expect(await Bun.file(modelsPath).text()).toBe(before);
		});

		it.each(["stored", "runtime"] as const)(
			"refuses stale auth: none when a %s key arrives before a same-origin commit",
			async source => {
				const original = "# Local inference\nproviders:\n  vllm:\n    baseUrl: http://127.0.0.1:8000/v1\n";
				await Bun.write(modelsPath, original);
				const key = "test-vllm-key";
				if (source === "stored") {
					const peer = await AuthStorage.create(path.join(dir, "auth.db"));
					restore.push(() => peer.close());
					changeCredentialsBeforeRename(() => peer.set("vllm", { type: "api_key", key }));
				} else {
					changeCredentialsBeforeRename(() => auth.setRuntimeApiKey("vllm", key));
				}
				const baseUrl = "http://127.0.0.1:8000/other/v1";
				const input = { provider: "vllm", values: { baseUrl } };
				await expect(controls.execute("provider.endpoint.set", input)).rejects.toMatchObject({ code: "busy" });
				expect(await Bun.file(modelsPath).text()).toBe(original);
				await expect(controls.execute("provider.endpoint.set", input)).resolves.toMatchObject({ saved: true });
				const { vllm } = await models();
				expect(vllm?.baseUrl).toBe(baseUrl);
				expect(vllm?.auth).toBeUndefined();
			},
		);

		it("preserves explicit auth: none on a LiteLLM endpoint edit", async () => {
			await Bun.write(
				modelsPath,
				YAML.stringify({ providers: { litellm: { baseUrl: "http://localhost:4000/v1", auth: "none" } } }),
			);
			changeCredentialsBeforeRename(() => auth.set("litellm", { type: "api_key", key: "test-litellm-key" }));
			const baseUrl = "http://localhost:4000/v2";
			await expect(
				controls.execute("provider.endpoint.set", { provider: "litellm", values: { baseUrl } }),
			).resolves.toMatchObject({ saved: true });
			expect((await models()).litellm).toMatchObject({ baseUrl, auth: "none" });
		});

		it("refuses a preset add when a key is stored after its check and before the rename", async () => {
			// A pasted key: no env key or entry counts, only the stored row that arrives.
			changeCredentialsBeforeRename(() => auth.set("litellm", { type: "api_key", key: "sk-arrived-before-rename" }));
			await expect(
				controls.execute("provider.preset.add", {
					presetId: "litellm",
					baseUrl: "https://b.example.test/v1",
					apiKey: "sk-litellm-pasted",
				}),
			).rejects.toMatchObject({ code: "credential_rebind_required" });
			expect(await Bun.file(modelsPath).exists()).toBe(false);
		});

		/**
		 * Record, at each models.yml rename, whether another connection could start a credential write
		 * then: it can't while the store's write lock is held.
		 */
		function probeCredentialLockAtRename(): boolean[] {
			const lockedAtRename: boolean[] = [];
			const rename = fsSync.renameSync;
			const renameSpy = spyOn(fsSync, "renameSync").mockImplementation((from, to) => {
				if (String(to).endsWith("models.yml") && String(from).endsWith(".tmp")) {
					const peer = new Database(path.join(dir, "auth.db"));
					try {
						peer.run("PRAGMA busy_timeout = 0");
						peer.run("BEGIN IMMEDIATE");
						peer.run("ROLLBACK");
						lockedAtRename.push(false);
					} catch (error) {
						// Only "the database is locked" counts; any other failure fails the probe.
						lockedAtRename.push((error as { code?: unknown }).code === "SQLITE_BUSY");
					} finally {
						peer.close();
					}
				}
				return rename(from, to);
			});
			restore.push(() => renameSpy.mockRestore());
			return lockedAtRename;
		}

		it("renames models.yml while no other process can commit a credential", async () => {
			const lockedAtRename = probeCredentialLockAtRename();
			expect(
				await controls.execute("provider.endpoint.set", {
					provider: "litellm",
					values: { baseUrl: "https://first.litellm.example.test/v1" },
				}),
			).toMatchObject({ saved: true });
			expect(
				await controls.execute("provider.preset.add", {
					presetId: "litellm",
					baseUrl: "https://first.litellm.example.test/v1",
					apiKey: "sk-litellm-new",
					replace: true,
				}),
			).toMatchObject({ saved: true });
			// Each commit ran under the lock, so a key from another process lands before (and is checked)
			// or after (a choice made for the committed address).
			expect(lockedAtRename).toEqual([true, true]);
		});

		it("sends a key stored right after the commit to the new endpoint, never the previous one", async () => {
			useRealRefresh();
			const previous = modelsServer(["previous-model"]);
			const next = modelsServer(["next-model"]);
			try {
				// The live registry still uses the implicit environment address.
				process.env.OLLAMA_BASE_URL = previous.origin;
				await registry.refresh("offline");
				// Right after the commit (the rename and its recheck; here at the directory sync), before the
				// registry reloads, a key is stored and its provider refresh starts, as `auth.apiKey.store` does.
				const open = fs.open;
				const directory = path.dirname(modelsPath);
				let keyRefresh: Promise<void> | undefined;
				const openSpy = spyOn(fs, "open").mockImplementation(async (file, ...rest) => {
					if (!keyRefresh && String(file) === directory) {
						await auth.set("ollama", { type: "api_key", key: "sk-stored-after-commit" });
						keyRefresh = registry.refreshProvider("ollama", "online-if-uncached");
					}
					return open(file, ...rest);
				});
				restore.push(() => openSpy.mockRestore());
				expect(
					await controls.execute("provider.endpoint.set", {
						provider: "ollama",
						values: { baseUrl: next.origin },
					}),
				).toMatchObject({ saved: true });
				expect(keyRefresh).toBeDefined();
				await keyRefresh;
				// Both refreshes ran on the committed entry; the previous address was never contacted.
				expect(previous.seen).toEqual([]);
				expect(next.seen.filter(line => line.startsWith("/api/tags"))).toHaveLength(2);
			} finally {
				previous.server.stop(true);
				next.server.stop(true);
			}
		});

		it("sends the live session's next request to the endpoint an endpoint move committed (#8597)", async () => {
			useRealRefresh();
			const previous = modelsServer(["shared-model"]);
			const next = modelsServer(["shared-model"]);
			try {
				process.env.OLLAMA_BASE_URL = previous.origin;
				await registry.refresh("offline");
				const scope = session.credentialSessionId;
				await registry.refreshProvider("ollama", "online", scope);
				const selected = registry
					.getAvailable(scope)
					.find(model => model.provider === "ollama" && model.id === "shared-model");
				if (!selected) throw new Error("Expected the discovered Ollama model");
				await session.setModel(selected, "default");
				const requested: (string | undefined)[] = [];
				const mock = createMockModel({ responses: [{ content: ["ok"] }] });
				session.agent.streamFn = (model, context, options) => {
					requested.push(model.baseUrl);
					return mock.stream(model, context, options);
				};

				expect(
					await controls.execute("provider.endpoint.set", {
						provider: "ollama",
						values: { baseUrl: next.origin },
					}),
				).toMatchObject({ saved: true });
				await session.prompt("hello");

				expect(requested).toHaveLength(1);
				expect(requested[0]?.startsWith(next.origin)).toBe(true);
				expect(session.model?.id).toBe("shared-model");
			} finally {
				previous.server.stop(true);
				next.server.stop(true);
			}
		});

		it("keeps the commit reload ahead of same-scope discovery during a saved-model restore", async () => {
			useRealRefresh();
			const previous = modelsServer(["previous-model"]);
			const next = modelsServer(["next-model"]);
			try {
				process.env.OLLAMA_BASE_URL = previous.origin;
				await registry.refresh("offline");
				const scope = session.credentialSessionId;
				const releaseRestore = await registry.reserveSavedModelRestore(scope);
				const entered = Promise.withResolvers<void>();
				const writeGate = Promise.withResolvers<void>();
				const open = fs.open;
				const directory = path.dirname(modelsPath);
				let discovery: Promise<void> | undefined;
				// After the rename, while the write is still completing, the restore's own discovery starts.
				const openSpy = spyOn(fs, "open").mockImplementation(async (file, ...rest) => {
					if (!discovery && String(file) === directory) {
						discovery = registry.refreshProvider("ollama", "online", scope);
						entered.resolve();
						await writeGate.promise;
					}
					return open(file, ...rest);
				});
				restore.push(() => openSpy.mockRestore());
				const saved = controls.execute("provider.endpoint.set", {
					provider: "ollama",
					values: { baseUrl: next.origin },
				});
				await entered.promise;
				releaseRestore();
				writeGate.resolve();
				expect(await saved).toMatchObject({ saved: true });
				await discovery;
				expect(previous.seen).toEqual([]);
				expect(next.seen.filter(line => line.startsWith("/api/tags")).length).toBeGreaterThanOrEqual(1);
				expect(registry.find("ollama", "next-model", scope)).toBeDefined();
			} finally {
				previous.server.stop(true);
				next.server.stop(true);
			}
		});

		it("recovers from a rename that fails after its reload took a slot behind a restore", async () => {
			useRealRefresh();
			const previous = modelsServer(["previous-model"]);
			try {
				process.env.OLLAMA_BASE_URL = previous.origin;
				await registry.refresh("offline");
				const scope = session.credentialSessionId;
				const releaseRestore = await registry.reserveSavedModelRestore(scope);
				const rename = fsSync.renameSync;
				const renameSpy = spyOn(fsSync, "renameSync").mockImplementation((from, to) => {
					if (String(to).endsWith("models.yml")) throw new Error("fixture rename failure");
					return rename(from, to);
				});
				restore.push(() => renameSpy.mockRestore());
				await expect(
					controls.execute("provider.endpoint.set", {
						provider: "ollama",
						values: { baseUrl: "http://127.0.0.1:9" },
					}),
				).rejects.toThrow();
				expect(registry.hasPendingSavedModelCommit()).toBe(true);
				releaseRestore();
				// Acquisition waits for the commit reload and accepts its success.
				(await registry.reserveSavedModelRestore(scope))();
				await registry.refreshProvider("ollama", "online", scope);
				await registry.refreshProvider("ollama", "online", "foreign-scope");
				expect(previous.seen.filter(line => line.startsWith("/api/tags")).length).toBe(2);
				expect(registry.find("ollama", "previous-model", scope)).toBeDefined();
			} finally {
				previous.server.stop(true);
			}
		});

		const profile: ModelProfileConfig = {
			display_name: "Fenced",
			required_providers: ["litellm"],
			model_mapping: { default: "litellm/some-model" },
		};
		const movedLitellm = "https://moved.litellm.example.test/v1";
		const savedDocument = async () =>
			YAML.parse(await Bun.file(modelsPath).text()) as {
				providers?: Record<string, { baseUrl?: string }>;
				profiles?: Record<string, unknown>;
			};

		it("keeps a profile saved while endpoint.set awaits inside its models.yml update", async () => {
			const inside = Promise.withResolvers<void>();
			const gate = Promise.withResolvers<void>();
			const reload = auth.reload.bind(auth);
			const reloadSpy = spyOn(auth, "reload").mockImplementationOnce(async () => {
				inside.resolve();
				await gate.promise;
				await reload();
			});
			restore.push(() => reloadSpy.mockRestore());
			const moved = controls.execute("provider.endpoint.set", {
				provider: "litellm",
				values: { baseUrl: movedLitellm },
			});
			await inside.promise;
			const saved = registry.saveCustomModelProfile("during-endpoint", profile);
			await Bun.sleep(100);
			// The profile save waits for the lock endpoint.set holds...
			expect(await Bun.file(modelsPath).exists()).toBe(false);
			gate.resolve();
			await moved;
			await saved;
			// ...and both changes end up in models.yml.
			const document = await savedDocument();
			expect(document.providers?.litellm?.baseUrl).toBe(movedLitellm);
			expect(document.profiles?.["during-endpoint"]).toMatchObject({ display_name: "Fenced" });
		});

		it("merges into the document as it is after its awaited check, refusing if the provider moved", async () => {
			// An outside edit (no lock) during endpoint.set's awaited callback: an unrelated change survives...
			const outsideEdit = async (providers: Record<string, unknown>) => {
				const inside = Promise.withResolvers<void>();
				const gate = Promise.withResolvers<void>();
				const reload = auth.reload.bind(auth);
				const reloadSpy = spyOn(auth, "reload").mockImplementationOnce(async () => {
					inside.resolve();
					await gate.promise;
					await reload();
				});
				const pending = controls
					.execute("provider.endpoint.set", { provider: "litellm", values: { baseUrl: movedLitellm } })
					.catch((error: unknown) => error);
				await inside.promise;
				await Bun.write(modelsPath, YAML.stringify({ providers }));
				gate.resolve();
				const result = await pending;
				reloadSpy.mockRestore();
				return result;
			};
			expect(await outsideEdit({ other: { baseUrl: "https://other.example.test/v1" } })).toMatchObject({
				saved: true,
			});
			expect((await savedDocument()).providers).toMatchObject({
				other: { baseUrl: "https://other.example.test/v1" },
				litellm: { baseUrl: movedLitellm },
			});
			// ...while a change to the same provider refuses the write (busy, retryable) and keeps the edit.
			const edited = { litellm: { baseUrl: "https://hand-edited.example.test/v1" } };
			expect(await outsideEdit(edited)).toMatchObject({ code: "busy" });
			expect((await savedDocument()).providers).toEqual(edited);
		});

		it("keeps an endpoint change made while a profile save is mid-write", async () => {
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const realpath = fs.realpath;
			let paused = false;
			const realpathSpy = spyOn(fs, "realpath").mockImplementation((async (target, options) => {
				// The profile writer resolves the models directory right before writing, after reading under
				// the lock (lock acquisition resolves it too, so wait until the lock file exists).
				const locked = await fs.stat(`${modelsPath}.lock`).then(
					() => true,
					() => false,
				);
				if (!paused && locked && target === dir) {
					paused = true;
					entered.resolve();
					await release.promise;
				}
				const encoding = typeof options === "string" ? options : options?.encoding;
				return encoding === "buffer" ? realpath(target, { encoding: "buffer" }) : realpath(target, { encoding });
			}) as typeof fs.realpath);
			restore.push(() => realpathSpy.mockRestore());
			const saving = registry.saveCustomModelProfile("mid-write", profile);
			await entered.promise;
			const moved = controls.execute("provider.endpoint.set", {
				provider: "litellm",
				values: { baseUrl: movedLitellm },
			});
			await Bun.sleep(100);
			// endpoint.set waits for the lock the profile save holds...
			expect(await Bun.file(modelsPath).exists()).toBe(false);
			release.resolve();
			await saving;
			await moved;
			// ...then merges into the document that includes the profile.
			const document = await savedDocument();
			expect(document.profiles?.["mid-write"]).toMatchObject({ display_name: "Fenced" });
			expect(document.providers?.litellm?.baseUrl).toBe(movedLitellm);
		});

		it("reads a key another process stored before deciding auth: none", async () => {
			const peer = await AuthStorage.create(path.join(dir, "auth.db"));
			restore.push(() => peer.close());
			await peer.set("vllm", { type: "api_key", key: "sk-peer-vllm" });
			await controls.execute("provider.endpoint.set", {
				provider: "vllm",
				values: { baseUrl: "http://127.0.0.1:8000/v1" },
			});
			expect((await models()).vllm?.auth).toBeUndefined();
		});
	});

	it("refuses a loopback endpoint whose declared key doesn't resolve", async () => {
		for (const declaration of [{ apiKeyEnv: "VLLM_REMOTE_KEY" }, { credential: "store" }]) {
			const original = YAML.stringify({ providers: { vllm: { baseUrl: "http://127.0.0.1:1/v1", ...declaration } } });
			await Bun.write(modelsPath, original);
			await expect(
				controls.execute("provider.endpoint.set", {
					provider: "vllm",
					values: { baseUrl: "http://127.0.0.1:2/v1" },
				}),
			).rejects.toMatchObject({
				code: "credential_required",
				message:
					"This provider's settings name a key that isn't available. Save the key, or remove it from the provider's settings.",
			});
			expect(await Bun.file(modelsPath).text()).toBe(original);
		}
	});

	it("refuses a pasted key over signed-in accounts and leaves them intact", async () => {
		const oauth = {
			type: "oauth" as const,
			access: "oauth-access",
			refresh: "oauth-refresh",
			expires: Date.now() + 60_000,
		};
		await auth.set("minimax-code", oauth);
		await expect(
			controls.execute("provider.preset.add", { presetId: "minimax", apiKey: "sk-over-oauth" }),
		).rejects.toMatchObject({
			code: "signed_in_accounts",
			message: "This provider has signed-in accounts; remove them before saving a key here.",
		});
		expect(auth.get("minimax-code")).toMatchObject({ type: "oauth", access: "oauth-access" });
		expect(await Bun.file(modelsPath).exists()).toBe(false);
	});

	it("restores the original bytes when the written file does not load", async () => {
		const original = "# hand-written\nproviders:\n  litellm:\n    baseUrl: https://litellm.example.test/v1\n";
		await Bun.write(modelsPath, original);
		const relocate = spyOn(ModelsConfigFile, "relocate").mockReturnValue({
			invalidate: () => {},
			tryLoad: () => ({ status: "error", error: new Error("loader-refused") }),
		} as unknown as ConfigFile<ModelsConfig>);
		restore.push(() => relocate.mockRestore());
		await expect(
			controls.execute("provider.endpoint.set", {
				provider: "litellm",
				values: { baseUrl: "https://other.example.test/v1" },
			}),
		).rejects.toMatchObject({ code: "provider_setup_failed" });
		expect(await Bun.file(modelsPath).text()).toBe(original);
		await fs.rm(modelsPath);
		await expect(
			controls.execute("provider.endpoint.set", {
				provider: "lm-studio",
				values: { baseUrl: "http://127.0.0.1:1/v1" },
			}),
		).rejects.toMatchObject({ code: "provider_setup_failed" });
		expect(await Bun.file(modelsPath).exists()).toBe(false);
	});

	it("reports persistent models.yml lock failures as settings_locked and contention as busy without leaking paths", async () => {
		const operations = [
			["provider.endpoint.set", { provider: "lm-studio", values: { baseUrl: "http://127.0.0.1:1/v1" } }],
			["provider.preset.add", { presetId: "minimax", apiKey: "test-key-lock-distinction" }],
		] as const;

		for (const [operation, input] of operations) {
			const orphanSpy = spyOn(fileLock, "withFileLock").mockImplementationOnce(async filePath => {
				throw new fileLock.FileLockAcquireError(
					filePath,
					`${filePath}.lock`,
					50,
					`orphan transition retained at ${filePath}.lock.removing`,
					"orphan_transition",
					`${filePath}.lock.removing`,
				);
			});
			restore.push(() => orphanSpy.mockRestore());
			const orphanFailure = await controls.execute(operation, input).catch((error: unknown) => error);
			expect(orphanFailure).toMatchObject({
				code: "settings_locked",
				message:
					"Model settings are locked by a process that didn't finish; retrying won't help until that lock is cleaned up.",
			});
			const orphanText = `${String(orphanFailure)} ${JSON.stringify(orphanFailure)}`;
			for (const leaked of [dir, ".lock", "orphan_transition", "test-key-lock-distinction"]) {
				expect(orphanText).not.toContain(leaked);
			}

			const removalSpy = spyOn(fileLock, "withFileLock").mockImplementationOnce(async filePath => {
				throw new fileLock.FileLockAcquireError(
					filePath,
					`${filePath}.lock`,
					50,
					"dead owner",
					"acquire_timeout",
					undefined,
					{
						outcome: "cleanup_failed",
						message: "refused by host",
						manualCleanupCommand: `rm -rf -- '${filePath}.lock'`,
					},
				);
			});
			restore.push(() => removalSpy.mockRestore());
			const removalFailure = await controls.execute(operation, input).catch((error: unknown) => error);
			expect(removalFailure).toMatchObject({
				code: "settings_locked",
				message:
					"Model settings are locked by a process that didn't finish; retrying won't help until that lock is cleaned up.",
			});

			const contentionSpy = spyOn(fileLock, "withFileLock").mockImplementationOnce(async filePath => {
				throw new fileLock.FileLockAcquireError(filePath, `${filePath}.lock`, 50, "peer");
			});
			restore.push(() => contentionSpy.mockRestore());
			const contentionFailure = await controls.execute(operation, input).catch((error: unknown) => error);
			expect(contentionFailure).toMatchObject({
				code: "busy",
				message: "Model settings are being saved; try again in a moment.",
			});
			const contentionText = `${String(contentionFailure)} ${JSON.stringify(contentionFailure)}`;
			for (const leaked of [dir, ".lock", "test-key-lock-distinction"]) {
				expect(contentionText).not.toContain(leaked);
			}
		}
	});

	it("refuses header-incompatible API keys before any network probe or write", async () => {
		const live = modelsServer(["local-model"]);
		try {
			for (const apiKey of ["sk-bad-\u200bzwsp", "sk-bad-한글", "sk-bad-\u0085c1", "sk-bad-\u0100non-latin1"]) {
				await expect(
					controls.execute("provider.preset.add", { presetId: "minimax", apiKey }),
				).rejects.toMatchObject({
					code: "invalid_input",
					message: "The API key is malformed.",
				});
				await expect(
					controls.execute("provider.custom.add", {
						id: "custom-static",
						compatibility: "openai",
						baseUrl: "https://example.test/v1",
						apiKey,
						models: ["m"],
					}),
				).rejects.toMatchObject({
					code: "invalid_input",
					message: "The API key is malformed.",
				});
				await expect(
					controls.execute("provider.custom.add", {
						id: "custom-discover",
						compatibility: "openai",
						baseUrl: live.baseUrl,
						apiKey,
						discover: true,
					}),
				).rejects.toMatchObject({
					code: "invalid_input",
					message: "The API key is malformed.",
				});
			}
			expect(live.seen).toEqual([]);
			expect(auth.get("minimax-code")).toBeUndefined();
			expect(auth.get("custom-static")).toBeUndefined();
			expect(auth.get("custom-discover")).toBeUndefined();
			expect(await Bun.file(modelsPath).exists()).toBe(false);

			// Valid printable Latin-1 keys remain accepted, matching auth.apiKey.store.
			expect(
				await controls.execute("provider.preset.add", { presetId: "minimax", apiKey: "sk-latin1-\u00e9" }),
			).toMatchObject({ provider: "minimax-code", saved: true, credential: "stored" });
			expect(
				await controls.execute("provider.custom.add", {
					id: "custom-latin1",
					compatibility: "openai",
					baseUrl: live.baseUrl,
					apiKey: "sk-latin1-\u00ff",
					discover: true,
				}),
			).toMatchObject({ provider: "custom-latin1", saved: true, credential: "stored" });
		} finally {
			live.server.stop(true);
		}
	});

	it("resolves an opaque JSON key that static custom setup saved, even with an empty token field", async () => {
		const apiKey = JSON.stringify({ token: "", tenant: "acme" });
		expect(
			await controls.execute("provider.custom.add", {
				id: "custom-opaque-json",
				compatibility: "openai",
				baseUrl: "https://example.test/v1",
				apiKey,
				models: ["m"],
			}),
		).toMatchObject({ provider: "custom-opaque-json", saved: true, credential: "stored" });
		const destination = { baseUrl: "https://example.test/v1" };
		expect(await auth.peekApiKey("custom-opaque-json", destination)).toBe(apiKey);
		expect(await auth.getApiKey("custom-opaque-json", undefined, destination)).toBe(apiKey);
	});

	it("refuses environment-name references that resolve to header-incompatible or malformed keys", async () => {
		const live = modelsServer(["local-model"]);
		const badEnvName = "GJC_TEST_BAD_HEADER_API_KEY";
		const goodEnvName = "GJC_TEST_GOOD_HEADER_API_KEY";
		const prevBad = process.env[badEnvName];
		const prevGood = process.env[goodEnvName];
		try {
			for (const badValue of [
				"sk-env-\u200bzwsp",
				"sk-env-한글",
				"sk-env-\u0085c1",
				"sk-env-\u0100non-latin1",
				"sk-env-\nnewline",
				"   ",
				// Custom setup and discovery send the whole value as the bearer: a formatted JSON
				// wrapper with a valid `token` still cannot fit the header they send.
				JSON.stringify({ token: "sk-wrapped-token" }, null, 2),
			]) {
				process.env[badEnvName] = badValue;
				await expect(
					controls.execute("provider.preset.add", { presetId: "minimax", apiKey: badEnvName }),
				).rejects.toMatchObject({
					code: "invalid_input",
					message: "The API key is malformed.",
				});
				await expect(
					controls.execute("provider.custom.add", {
						id: "custom-env-static",
						compatibility: "openai",
						baseUrl: "https://example.test/v1",
						apiKey: badEnvName,
						models: ["m"],
					}),
				).rejects.toMatchObject({
					code: "invalid_input",
					message: "The API key is malformed.",
				});
				await expect(
					controls.execute("provider.custom.add", {
						id: "custom-env-discover",
						compatibility: "openai",
						baseUrl: live.baseUrl,
						apiKey: badEnvName,
						discover: true,
					}),
				).rejects.toMatchObject({
					code: "invalid_input",
					message: "The API key is malformed.",
				});
			}

			// Env-backed preset add without an explicit apiKey also rejects a header-incompatible preset env value.
			process.env.MINIMAX_CODE_API_KEY = "sk-env-\u200bzwsp";
			await expect(controls.execute("provider.preset.add", { presetId: "minimax" })).rejects.toMatchObject({
				code: "invalid_input",
				message: "The API key is malformed.",
			});
			delete process.env.MINIMAX_CODE_API_KEY;

			expect(live.seen).toEqual([]);
			expect(auth.get("minimax-code")).toBeUndefined();
			expect(auth.get("custom-env-static")).toBeUndefined();
			expect(auth.get("custom-env-discover")).toBeUndefined();
			expect(await Bun.file(modelsPath).exists()).toBe(false);

			// Valid environment-name reference succeeds, and if that env var later changes to a
			// header-incompatible value, saved-credential resolution refuses to return it.
			process.env[goodEnvName] = "sk-env-valid";
			expect(
				await controls.execute("provider.custom.add", {
					id: "custom-env-valid",
					compatibility: "openai",
					baseUrl: live.baseUrl,
					apiKey: goodEnvName,
					discover: true,
				}),
			).toMatchObject({ provider: "custom-env-valid", saved: true, credential: "stored" });
			expect(live.seen).toEqual(["/v1/models Bearer sk-env-valid"]);
			const destination = { baseUrl: live.baseUrl };
			expect(await auth.peekApiKey("custom-env-valid", destination)).toBe("sk-env-valid");
			expect(await auth.getApiKey("custom-env-valid", undefined, destination)).toBe("sk-env-valid");

			process.env[goodEnvName] = "sk-env-\u200bmutated";
			expect(await auth.peekApiKey("custom-env-valid", destination)).toBeUndefined();
			expect(await auth.getApiKey("custom-env-valid", undefined, destination)).toBeUndefined();

			// Valid header-compatible keys beginning with `!` resolved from an env-name reference or
			// an existing stored `!command` credential remain accepted across setup and resolution.
			process.env[goodEnvName] = "!token-env-valid";
			expect(
				await controls.execute("provider.preset.add", { presetId: "minimax", apiKey: goodEnvName }),
			).toMatchObject({ provider: "minimax-code", saved: true, credential: "stored" });
			expect(
				await controls.execute("provider.custom.add", {
					id: "custom-env-bang-static",
					compatibility: "openai",
					baseUrl: "https://example.test/v1",
					apiKey: goodEnvName,
					models: ["m"],
				}),
			).toMatchObject({ provider: "custom-env-bang-static", saved: true, credential: "stored" });
			expect(
				await controls.execute("provider.custom.add", {
					id: "custom-env-bang-discover",
					compatibility: "openai",
					baseUrl: live.baseUrl,
					apiKey: goodEnvName,
					discover: true,
				}),
			).toMatchObject({ provider: "custom-env-bang-discover", saved: true, credential: "stored" });
			expect(live.seen).toContain("/v1/models Bearer !token-env-valid");
			expect(await auth.peekApiKey("custom-env-bang-discover", destination)).toBe("!token-env-valid");
			expect(await auth.getApiKey("custom-env-bang-discover", undefined, destination)).toBe("!token-env-valid");

			await auth.set("minimax-code", { type: "api_key", key: "!printf %s '!token-cmd-valid'" });
			expect(await auth.peekApiKey("minimax-code")).toBe("!token-cmd-valid");
			expect(await auth.getApiKey("minimax-code")).toBe("!token-cmd-valid");
			expect(
				await controls.execute("provider.preset.add", {
					presetId: "minimax",
					replace: true,
				}),
			).toMatchObject({ provider: "minimax-code", saved: true, credential: "stored" });

			// After a stored env-name key rotates to a malformed value, a keyless preset add
			// must not treat the unusable stored row as a valid kept key.
			await auth.set("minimax-code", { type: "api_key", key: goodEnvName });
			process.env[goodEnvName] = "sk-env-\u200brotated-bad";
			delete process.env.MINIMAX_CODE_API_KEY;
			await expect(
				controls.execute("provider.preset.add", {
					presetId: "minimax",
					replace: true,
				}),
			).rejects.toMatchObject({
				code: "invalid_input",
				message: "This preset needs an API key.",
			});
		} finally {
			live.server.stop(true);
			if (prevBad === undefined) delete process.env[badEnvName];
			else process.env[badEnvName] = prevBad;
			if (prevGood === undefined) delete process.env[goodEnvName];
			else process.env[goodEnvName] = prevGood;
		}
	});
});
