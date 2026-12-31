import { expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
	type AssistantMessage,
	AuthStorage,
	getBundledModel,
	type Model,
	SqliteAuthCredentialStore,
} from "@gajae-code/ai";
import { createMockModel } from "@gajae-code/ai/providers/mock";
import { AssistantMessageEventStream } from "@gajae-code/ai/utils/event-stream";
import { getAgentDbPath, hookFetch, TempDir } from "@gajae-code/utils";
import { YAML } from "bun";
import { ModelRegistry } from "../src/config/model-registry";
import { createEmbeddedAgentSession } from "../src/sdk";
import { SessionManager } from "../src/session/session-manager";

function rateLimited(model: Model) {
	const stream = new AssistantMessageEventStream();
	queueMicrotask(() => {
		const message: AssistantMessage = {
			role: "assistant",
			content: [],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "error",
			errorMessage: "rate limit exceeded",
			errorStatus: 429,
			timestamp: Date.now(),
		};
		stream.push({ type: "start", partial: message });
		stream.push({ type: "error", reason: "error", error: message });
	});
	return stream;
}

for (const scenario of [
	"targetless startup",
	"smol role cycle",
	"smol chain after an unavailable head",
	"cycle outside role order",
	"cycle through pi/default outside role order",
	"fallback after 429",
	"fallback through pi/default after 429",
] as const) {
	test(`embedded ${scenario} leaves unused OAuth providers untouched`, async () => {
		using root = TempDir.createSync("@gjc-embedded-role-discovery-");
		const cwd = path.join(root.path(), "project");
		const agentDir = path.join(root.path(), "agent");
		await Promise.all([fs.mkdir(cwd), fs.mkdir(agentDir)]);
		const primary = getBundledModel("openai", "gpt-4o-mini");
		if (!primary) throw new Error("Expected bundled primary model");
		const primarySelector = `${primary.provider}/${primary.id}`;
		const secondary = { provider: "embedded-secondary", id: "cold-model" };
		const selector = `${secondary.provider}/${secondary.id}`;
		const modelRoles = {
			"targetless startup": {},
			"cycle outside role order": { slow: "openai/gpt-4o", smol: selector },
			"cycle through pi/default outside role order": {
				default: selector,
				slow: "openai/gpt-4o",
				smol: "pi/default",
			},
			"smol role cycle": { default: primarySelector, smol: selector, slow: "embedded-unrelated/other" },
			"smol chain after an unavailable head": {
				default: primarySelector,
				smol: ["unknown-provider/unavailable", selector],
				slow: "embedded-unrelated/other",
			},
			"fallback after 429": { default: [primarySelector, selector] },
			"fallback through pi/default after 429": {
				default: [selector, "embedded-unrelated/other"],
			},
		}[scenario];
		await Bun.write(
			path.join(agentDir, "config.yml"),
			YAML.stringify({
				modelRoles,
				fallback: { maxAttempts: 1 },
				retry: { baseDelayMs: 1 },
				compaction: { enabled: false },
			}),
		);
		const renewals: string[] = [];
		const store = await SqliteAuthCredentialStore.open(":memory:");
		const providers = Object.fromEntries(
			[secondary.provider, "embedded-unrelated"].map(provider => {
				const origin = `https://${provider}.example.test`;
				store.upsertAuthCredentialForProvider(provider, {
					type: "oauth",
					origin,
					access: `${provider}-expired`,
					refresh: `${provider}-refresh`,
					expires: Date.now() - 60_000,
				});
				return [
					provider,
					{
						baseUrl: `${origin}/v1`,
						api: "openai-responses",
						discovery: { type: "openai-models-list" },
						models: [],
					},
				];
			}),
		);
		await Bun.write(path.join(agentDir, "models.yml"), YAML.stringify({ providers }));
		const authStorage = new AuthStorage(store, {
			refreshOAuthCredential: async (provider, _id, credential) => {
				renewals.push(provider);
				return { ...credential, access: `${provider}-fresh`, expires: Date.now() + 3_600_000 };
			},
		});
		const requests: string[] = [];
		const catalog = `https://${secondary.provider}.example.test/v1/models`;
		using _fetch = hookFetch((input, init) => {
			const url = String(input);
			requests.push(url);
			const bearer = new Headers(init?.headers).get("Authorization");
			if (url !== catalog || bearer !== `Bearer ${secondary.provider}-fresh`)
				return new Response(null, { status: 401 });
			return Response.json({ data: [{ id: secondary.id }] });
		});
		try {
			await authStorage.reload();
			authStorage.setRuntimeApiKey(primary.provider, "synthetic-primary-key");
			const embedded = await createEmbeddedAgentSession({
				cwd,
				agentDir,
				authStorage,
				model: scenario === "targetless startup" ? undefined : primary,
				storage: { persist: false },
				systemPrompt: ["Trusted prompt"],
				trustedPromptOnly: true,
				disableExtensionDiscovery: true,
				enableMCP: false,
				enableLsp: false,
				slashCommands: [],
			});
			const { session } = embedded;
			try {
				expect(renewals).toEqual([]);
				expect(requests).toEqual([]);
				if (scenario === "targetless startup") {
					expect(session.model?.provider).toBe(primary.provider);
					return;
				}
				expect(session.model).toMatchObject({ provider: primary.provider, id: primary.id });
				if (scenario !== "fallback after 429" && scenario !== "fallback through pi/default after 429") {
					const order =
						scenario === "cycle outside role order" || scenario === "cycle through pi/default outside role order"
							? ["slow", "smol"]
							: ["default", "smol", "slow"];
					const result = await session.cycleRoleModels(order, { temporary: true });
					expect(result).toMatchObject({ role: "smol", model: secondary });
					expect(session.model).toMatchObject(secondary);
				} else {
					if (scenario === "fallback through pi/default after 429") {
						session.setConfiguredModelChain("default", [primarySelector, "pi/default"], "model-selection");
					}
					const calls: string[] = [];
					const success = createMockModel({ responses: [{ content: ["Fallback accepted"] }] });
					session.agent.streamFn = (model, context, options) => {
						calls.push(`${model.provider}/${model.id}`);
						return model.provider === primary.provider
							? rateLimited(model)
							: success.stream(model, context, options);
					};
					await session.prompt("Use the configured fallback");
					await session.waitForIdle();
					expect(calls).toEqual([primarySelector, selector]);
					expect(session.messages.at(-1)).toMatchObject({
						role: "assistant",
						content: [{ type: "text", text: "Fallback accepted" }],
						stopReason: "stop",
					});
				}
				expect(renewals).toEqual([secondary.provider]);
				expect(requests).toEqual([catalog]);
			} finally {
				await session.dispose();
				await embedded.releaseResources();
			}
		} finally {
			authStorage.close();
		}
	});
}

test("an API-key pinned startup keeps cold same-provider role discovery", async () => {
	using root = TempDir.createSync("@gjc-embedded-pinned-role-2-");
	const cwd = path.join(root.path(), "project");
	const agentDir = path.join(root.path(), "agent");
	await Promise.all([fs.mkdir(cwd), fs.mkdir(agentDir)]);
	await fs.mkdir(path.join(cwd, ".gjc"), { recursive: true });
	await Bun.write(
		path.join(cwd, ".gjc", "settings.json"),
		JSON.stringify({ modelRoles: { default: "google/gemini-1.5-flash", smol: "google/cold-model" } }),
	);
	const authStorage = await AuthStorage.create(path.join(root.path(), "auth.db"));
	await authStorage.set("google", [
		{ type: "api_key", key: "fixture-google-key", origin: "https://generativelanguage.googleapis.com" },
	]);
	const row = authStorage.listCredentialInventory("google")[0];
	if (!row) throw new Error("Expected stored api_key row");
	const discoveryCalls: Array<[string, string, string | undefined]> = [];
	const originalRefreshProvider = ModelRegistry.prototype.refreshProvider;
	const discovery = vi.spyOn(ModelRegistry.prototype, "refreshProvider").mockImplementation(async function (
		this: ModelRegistry,
		provider: string,
		strategy = "online-if-uncached",
		id?: string,
	) {
		if (strategy === "offline") {
			return originalRefreshProvider.call(this, provider, strategy, id);
		}
		discoveryCalls.push([provider, strategy, id]);
		this.registerProvider(provider, {
			baseUrl: "https://generativelanguage.googleapis.com/v1beta",
			api: "google-generative-ai",
			// An apiKey here would override the pinned stored key.
			oauth: {
				name: "Fixture OAuth",
				login: async () => {
					throw new Error("Unexpected fixture login");
				},
				refreshToken: async credentials => credentials,
				getApiKey: credentials => credentials.access,
			},
			models: ["gemini-1.5-flash", "cold-model"].map(id => ({
				id,
				name: id,
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 128000,
				maxTokens: 8192,
			})),
		});
	});
	try {
		const embedded = await createEmbeddedAgentSession({
			cwd,
			agentDir,
			storage: { persist: false },
			authStorage,
			modelPattern: "google/gemini-1.5-flash",
			credentialSelector: {
				provider: "google",
				selector: { kind: "id", value: String(row.id) },
				raw: `google/id:${row.id}`,
			},
			systemPrompt: ["Trusted prompt"],
			trustedPromptOnly: true,
			disableExtensionDiscovery: true,
			enableMCP: false,
			enableLsp: false,
			slashCommands: [],
		});
		try {
			expect(embedded.session.model).toMatchObject({ provider: "google", id: "gemini-1.5-flash" });
			expect(discoveryCalls).toEqual([]);
			const result = await embedded.session.cycleRoleModels(["default", "smol"]);
			expect(result?.role).toBe("smol");
			expect(embedded.session.model).toMatchObject({ provider: "google", id: "cold-model" });
			expect(discoveryCalls).toEqual([["google", "online-if-uncached", embedded.session.credentialSessionId]]);
		} finally {
			await embedded.session.dispose();
			await embedded.releaseResources();
		}
	} finally {
		discovery.mockRestore();
		authStorage.close();
	}
});

test("an identity-only legacy transcript discovers its profile's cold role provider before restore", async () => {
	using root = TempDir.createSync("@gjc-embedded-legacy-profile-role-");
	const cwd = path.join(root.path(), "project");
	const agentDir = path.join(root.path(), "agent");
	await Promise.all([fs.mkdir(cwd), fs.mkdir(agentDir)]);
	const primary = getBundledModel("openai", "gpt-4o-mini");
	if (!primary) throw new Error("Expected bundled primary model");
	const primarySelector = `${primary.provider}/${primary.id}`;
	const coldProvider = "embedded-legacy-secondary";
	const coldModel = "cold-role-model";
	const coldSelector = `${coldProvider}/${coldModel}`;
	const profileName = "legacy-role-profile";
	await Bun.write(
		path.join(agentDir, "models.yml"),
		YAML.stringify({
			providers: {
				[coldProvider]: {
					baseUrl: `https://${coldProvider}.example.test/v1`,
					api: "openai-responses",
					discovery: { type: "openai-models-list" },
					models: [],
				},
			},
			profiles: {
				[profileName]: {
					required_providers: [primary.provider],
					model_mapping: { default: primarySelector, executor: coldSelector },
				},
			},
		}),
	);
	const sessionDir = path.join(root.path(), "sessions");
	const legacyManager = SessionManager.create(cwd, sessionDir);
	legacyManager.appendConfiguredModelChain({
		role: "default",
		entries: [primarySelector],
		origin: "profile-activation",
		identity: profileName,
		explicitHead: true,
	});
	await legacyManager.ensureOnDisk();
	await legacyManager.flush();
	const legacyFile = legacyManager.getSessionFile();
	if (!legacyFile) throw new Error("Expected persisted legacy session file");
	await legacyManager.close();

	const authStorage = await AuthStorage.create(path.join(root.path(), "auth.db"));
	authStorage.setRuntimeApiKey(primary.provider, "synthetic-primary-key");
	authStorage.setRuntimeApiKey(coldProvider, "synthetic-cold-key");
	const discoveryCalls: Array<[string, string]> = [];
	const originalRefreshProvider = ModelRegistry.prototype.refreshProvider;
	const discovery = vi.spyOn(ModelRegistry.prototype, "refreshProvider").mockImplementation(async function (
		this: ModelRegistry,
		provider: string,
		strategy = "online-if-uncached",
		id?: string,
	) {
		if (strategy === "offline") return originalRefreshProvider.call(this, provider, strategy, id);
		discoveryCalls.push([provider, strategy]);
		if (provider === coldProvider) {
			this.registerProvider(coldProvider, {
				baseUrl: `https://${coldProvider}.example.test/v1`,
				apiKey: "synthetic-cold-key",
				api: "openai-responses",
				models: [
					{
						id: coldModel,
						name: "Cold Role Model",
						reasoning: false,
						input: ["text"],
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
						contextWindow: 128000,
						maxTokens: 8192,
					},
				],
			});
		}
	});
	try {
		const embedded = await createEmbeddedAgentSession({
			cwd,
			agentDir,
			authStorage,
			storage: { directory: sessionDir, file: legacyFile },
			systemPrompt: ["Trusted prompt"],
			trustedPromptOnly: true,
			disableExtensionDiscovery: true,
			enableMCP: false,
			enableLsp: false,
			slashCommands: [],
		});
		try {
			expect(discoveryCalls.filter(([provider]) => provider === coldProvider)).toEqual([
				[coldProvider, "online-if-uncached"],
			]);
			expect(embedded.session.getActiveModelProfile()).toBe(profileName);
			expect(embedded.session.getUnavailableModelProfile()).toBeUndefined();
			expect(embedded.session.getAgentModelOverrides().executor).toBe(coldSelector);
			expect(embedded.session.model).toMatchObject({ provider: primary.provider, id: primary.id });
		} finally {
			await embedded.session.dispose();
			await embedded.releaseResources();
		}
	} finally {
		discovery.mockRestore();
		authStorage.close();
	}
});

test("a factory-owned embedded resume awaits persisted role discovery before restoring bindings", async () => {
	using root = TempDir.createSync("@gjc-embedded-factory-role-");
	const cwd = path.join(root.path(), "project");
	const agentDir = path.join(root.path(), "agent");
	await Promise.all([fs.mkdir(cwd), fs.mkdir(agentDir)]);
	const primary = getBundledModel("openai", "gpt-4o-mini");
	if (!primary) throw new Error("Expected bundled primary model");
	const primarySelector = `${primary.provider}/${primary.id}`;
	const coldProvider = "embedded-factory-secondary";
	const coldModel = "cold-factory-role";
	const coldSelector = `${coldProvider}/${coldModel}`;
	const fallbackSelector = "gpt-4o-mini";
	await Bun.write(
		path.join(agentDir, "models.yml"),
		YAML.stringify({
			providers: {
				[coldProvider]: {
					baseUrl: `https://${coldProvider}.example.test/v1`,
					api: "openai-responses",
					discovery: { type: "openai-models-list" },
					models: [],
				},
			},
		}),
	);
	const authDb = getAgentDbPath(agentDir);
	await fs.mkdir(path.dirname(authDb), { recursive: true });
	const authStorage = await AuthStorage.create(authDb);
	await authStorage.set(primary.provider, [{ type: "api_key", key: "synthetic-primary-key" }]);
	await authStorage.set(coldProvider, [{ type: "api_key", key: "synthetic-cold-key" }]);
	authStorage.close();

	const sessionDir = path.join(root.path(), "sessions");
	const manager = SessionManager.create(cwd, sessionDir);
	manager.appendSessionModelProfileState({
		version: 1,
		preset: "missing-role-profile",
		sessionScoped: true,
		presetRoles: {
			defaultSelector: primarySelector,
			modelRoles: {},
			agentModelOverrides: { executor: [coldSelector, fallbackSelector] },
		},
		roleOverrides: { modelRoles: {}, agentModelOverrides: {} },
	});
	await manager.ensureOnDisk();
	await manager.flush();
	const sessionFile = manager.getSessionFile();
	if (!sessionFile) throw new Error("Expected persisted session file");
	await manager.close();

	const refreshStarted = Promise.withResolvers<void>();
	const releaseRefresh = Promise.withResolvers<void>();
	let registered = false;
	const originalRefreshProvider = ModelRegistry.prototype.refreshProvider;
	const discovery = vi.spyOn(ModelRegistry.prototype, "refreshProvider").mockImplementation(async function (
		this: ModelRegistry,
		provider: string,
		strategy = "online-if-uncached",
		id?: string,
	) {
		if (strategy === "offline") return originalRefreshProvider.call(this, provider, strategy, id);
		if (provider !== coldProvider) return;
		refreshStarted.resolve();
		await releaseRefresh.promise;
		if (registered) return;
		registered = true;
		this.registerProvider(coldProvider, {
			baseUrl: `https://${coldProvider}.example.test/v1`,
			api: "openai-responses",
			apiKey: "synthetic-cold-key",
			models: [
				{
					id: coldModel,
					name: "Cold Factory Role Model",
					reasoning: false,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 128000,
					maxTokens: 8192,
				},
			],
		});
	});
	try {
		const creation = createEmbeddedAgentSession({
			cwd,
			agentDir,
			storage: { directory: sessionDir, file: sessionFile },
			systemPrompt: ["Trusted prompt"],
			trustedPromptOnly: true,
			disableExtensionDiscovery: true,
			enableMCP: false,
			enableLsp: false,
			slashCommands: [],
			toolNames: [],
			skipPythonPreflight: true,
		});
		const started = await Promise.race([refreshStarted.promise.then(() => true), Bun.sleep(5000).then(() => false)]);
		expect(started).toBe(true);
		let settled = false;
		void creation.then(
			() => {
				settled = true;
			},
			() => {
				settled = true;
			},
		);
		await Bun.sleep(1000);
		expect(settled).toBe(false);
		releaseRefresh.resolve();
		const embedded = await creation;
		try {
			expect(embedded.session.getActiveModelProfile()).toBe("missing-role-profile");
			expect(embedded.session.getAgentModelOverrides().executor).toEqual([coldSelector, fallbackSelector]);
			expect(embedded.session.resolveRoleModel("executor")).toMatchObject({
				provider: coldProvider,
				id: coldModel,
			});
		} finally {
			await embedded.session.dispose();
			await embedded.releaseResources();
		}
	} finally {
		releaseRefresh.resolve();
		discovery.mockRestore();
	}
}, 15_000);

test("a concrete startup model does not eagerly refresh a pinned provider role", async () => {
	using root = TempDir.createSync("@gjc-embedded-pinned-role-3-");
	const cwd = path.join(root.path(), "project");
	const agentDir = path.join(root.path(), "agent");
	await Promise.all([fs.mkdir(cwd), fs.mkdir(agentDir)]);
	await fs.mkdir(path.join(cwd, ".gjc"), { recursive: true });
	await Bun.write(
		path.join(cwd, ".gjc", "settings.json"),
		JSON.stringify({ modelRoles: { smol: "google/cold-model" } }),
	);
	const authStorage = await AuthStorage.create(path.join(root.path(), "auth.db"));
	await authStorage.set("google", [
		{
			type: "oauth",
			access: "pinned-token",
			refresh: "pinned-refresh",
			expires: Date.now() + 3_600_000,
			email: "pinned@example.test",
		},
	]);
	const pinned = authStorage.listCredentialInventory("google")[0];
	if (!pinned) throw new Error("Expected stored oauth row");
	const google = getBundledModel("google", "gemini-1.5-flash");
	if (!google) throw new Error("Expected bundled Google model");
	const discoveryCalls: Array<[string, string, string | undefined]> = [];
	const originalRefreshProvider = ModelRegistry.prototype.refreshProvider;
	const discovery = vi.spyOn(ModelRegistry.prototype, "refreshProvider").mockImplementation(async function (
		this: ModelRegistry,
		provider: string,
		strategy = "online-if-uncached",
		id?: string,
	) {
		if (strategy === "offline") {
			return originalRefreshProvider.call(this, provider, strategy, id);
		}
		discoveryCalls.push([provider, strategy, id]);
	});
	try {
		const embedded = await createEmbeddedAgentSession({
			cwd,
			agentDir,
			storage: { persist: false },
			authStorage,
			model: google,
			credentialSelector: {
				provider: "google",
				selector: { kind: "id", value: String(pinned.id) },
				raw: `google/id:${pinned.id}`,
			},
			systemPrompt: ["Trusted prompt"],
			trustedPromptOnly: true,
			disableExtensionDiscovery: true,
			enableMCP: false,
			enableLsp: false,
			slashCommands: [],
		});
		try {
			expect(embedded.session.model).toMatchObject({ provider: "google", id: "gemini-1.5-flash" });
			expect(discoveryCalls).toEqual([]);
		} finally {
			await embedded.session.dispose();
			await embedded.releaseResources();
		}
	} finally {
		discovery.mockRestore();
		authStorage.close();
	}
});
