import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { closeModelCache, DEFAULT_MODEL_PER_PROVIDER, Effort, getBundledModel, type Model } from "@gajae-code/ai";
import { ConfigFile } from "@gajae-code/coding-agent/config/config-file";
import * as modelPresetRegistryModule from "@gajae-code/coding-agent/config/model-preset-registry";
import { ModelRegistry, ModelsConfigFile } from "@gajae-code/coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@gajae-code/coding-agent/config/settings";
import { createAgentSession } from "@gajae-code/coding-agent/sdk";
import { AuthStorage } from "@gajae-code/coding-agent/session/auth-storage";
import { SessionManager } from "@gajae-code/coding-agent/session/session-manager";
import { getAgentDbPath, getAgentDir, hookFetch, logger, Snowflake, setAgentDir } from "@gajae-code/utils";

setDefaultTimeout(20_000);

describe("createAgentSession deferred model pattern resolution", () => {
	let tempDir: string;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;

	beforeEach(async () => {
		resetSettingsForTest();
		tempDir = path.join(os.tmpdir(), `pi-sdk-model-selection-${Snowflake.next()}`);
		fs.mkdirSync(tempDir, { recursive: true });
		authStorage = await AuthStorage.create(path.join(tempDir, "testauth.db"));
		modelRegistry = new ModelRegistry(authStorage, path.join(tempDir, "models.yml"));
		registerRuntimeProvider(modelRegistry);
	});

	afterEach(async () => {
		resetSettingsForTest();
		await modelRegistry?.dispose();
		authStorage?.close();
		if (tempDir && fs.existsSync(tempDir)) {
			fs.rmSync(tempDir, { recursive: true, force: true });
		}
	});

	function registerRuntimeProvider(target: ModelRegistry): void {
		target.registerProvider("runtime-provider", {
			baseUrl: "http://127.0.0.1:9/v1",
			apiKey: "RUNTIME_KEY",
			api: "openai-completions",
			models: [
				{
					id: "runtime-model",
					name: "Runtime Model",
					reasoning: false,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 128000,
					maxTokens: 8192,
				},
				{
					id: "runtime-reasoning-model",
					name: "Runtime Reasoning Model",
					reasoning: true,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 128000,
					maxTokens: 8192,
					compat: { supportsReasoningEffort: true },
					thinking: {
						minLevel: Effort.Minimal,
						maxLevel: Effort.High,
						mode: "effort",
						defaultLevel: Effort.Low,
					},
				},
				{
					id: "runtime-global-b",
					name: "Runtime Global B",
					reasoning: true,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 128000,
					maxTokens: 8192,
					compat: { supportsReasoningEffort: true },
					thinking: {
						minLevel: Effort.Minimal,
						maxLevel: Effort.High,
						mode: "effort",
						defaultLevel: Effort.Low,
					},
				},
				{
					id: "runtime-policy-c",
					name: "Runtime Policy C",
					reasoning: true,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 128000,
					maxTokens: 8192,
					compat: { supportsReasoningEffort: true },
					thinking: {
						minLevel: Effort.Minimal,
						maxLevel: Effort.High,
						mode: "effort",
						defaultLevel: Effort.Low,
					},
				},
			],
		});
	}

	function buildSessionOptions(modelPattern?: string, sessionManager: SessionManager = SessionManager.inMemory()) {
		return {
			cwd: tempDir,
			agentDir: tempDir,
			sessionManager,
			disableExtensionDiscovery: true,
			extensions: [],
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			workspaceTree: { rootPath: tempDir, rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
			toolNames: [],
			rules: [],
			modelRegistry,
			modelPattern,
		};
	}

	interface OwnedDiscoveryFixture {
		root: string;
		agentDir: string;
		provider: string;
		modelId: string;
		foreignProvider: string;
		foreignRowId: number;
		wrongRowId: number;
		selectedRowId: number;
		commandRowId: number;
		commandMarker: string;
		preloadedRegistry?: ModelRegistry;
		cleanup(): Promise<void>;
	}

	async function seedOwnedDiscoveryFixture(
		cacheCredential: "wrong" | "selected" = "selected",
		keepRegistry = cacheCredential === "wrong",
	): Promise<OwnedDiscoveryFixture> {
		const root = path.join(tempDir, `owned-${Snowflake.next()}`);
		const agentDir = path.join(root, "agent");
		const modelsPath = path.join(agentDir, "models.yml");
		const cacheDbPath = path.join(agentDir, "models.db");
		const provider = "fixture-owned-discovery";
		const foreignProvider = "fixture-foreign-discovery";
		const modelId = "discovered-only-model";
		const baseUrl = "https://owned-discovery.example.test/v1";
		const commandMarker = path.join(root, "command-ran");
		const originalAgentDir = getAgentDir();
		const originalGjcAgentDir = process.env.GJC_CODING_AGENT_DIR;
		const originalPiAgentDir = process.env.PI_CODING_AGENT_DIR;
		const originalRelocate = ModelsConfigFile.relocate.bind(ModelsConfigFile);
		let restoreModelsConfigRelocate: (() => void) | undefined;
		let seedAuth: AuthStorage | undefined;
		let seedRegistry: ModelRegistry | undefined;

		const restoreEnvironment = () => {
			setAgentDir(originalAgentDir);
			if (originalGjcAgentDir === undefined) delete process.env.GJC_CODING_AGENT_DIR;
			else process.env.GJC_CODING_AGENT_DIR = originalGjcAgentDir;
			if (originalPiAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = originalPiAgentDir;
		};
		const cleanup = async () => {
			restoreModelsConfigRelocate?.();
			await seedRegistry?.dispose();
			closeModelCache(cacheDbPath);
			closeModelCache();
			seedAuth?.close();
			restoreEnvironment();
			await fs.promises.rm(root, { recursive: true, force: true });
			expect(fs.existsSync(root)).toBe(false);
		};

		try {
			await Bun.write(
				modelsPath,
				JSON.stringify({
					providers: {
						[provider]: {
							baseUrl: baseUrl.replace(/\/v1$/, ""),
							api: "openai-responses",
							discovery: { type: "openai-models-list" },
						},
					},
				}),
			);
			const wrongKey = ["fixture", "literal", "wrong"].join("-");
			const selectedKey = ["fixture", "literal", "selected"].join("-");
			const foreignKey = ["fixture", "literal", "foreign"].join("-");
			const commandReference = `!printf command-ran > ${JSON.stringify(commandMarker)}`;
			seedAuth = await AuthStorage.create(getAgentDbPath(agentDir));
			await seedAuth.set(provider, [
				{ type: "api_key", key: wrongKey },
				{ type: "api_key", key: selectedKey },
				{ type: "api_key", key: commandReference },
			]);
			await seedAuth.set(foreignProvider, [{ type: "api_key", key: foreignKey }]);
			const rows = seedAuth.listCredentialInventory(provider);
			const foreignRow = seedAuth.listCredentialInventory(foreignProvider)[0];
			const wrongRow = rows[0];
			const selectedRow = rows[1];
			const commandRow = rows[2];
			if ([foreignRow, wrongRow, selectedRow, commandRow].some(row => row?.credentialKind !== "api_key")) {
				throw new Error("Expected literal and command API-key fixture rows");
			}

			seedRegistry = new ModelRegistry(seedAuth, modelsPath);
			if (cacheCredential === "selected") {
				expect(await seedAuth.getApiKey(provider)).toBe(wrongKey);
			}
			const cacheKey = cacheCredential === "selected" ? selectedKey : wrongKey;
			let seedRequests = 0;
			using _seedFetch = hookFetch((input, init) => {
				seedRequests += 1;
				expect(String(input)).toBe(`${baseUrl}/models`);
				expect(new Headers(init?.headers).get("Authorization")).toBe(`Bearer ${cacheKey}`);
				return new Response(JSON.stringify({ data: [{ id: modelId }] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			});
			await seedRegistry.refreshProvider(provider, "online");
			expect(seedRequests).toBe(1);
			expect(seedRegistry.find(provider, modelId)).toBeDefined();
			const preloadedRegistry = keepRegistry ? seedRegistry : undefined;
			if (!preloadedRegistry) {
				seedAuth.close();
				seedAuth = undefined;
			}
			closeModelCache(cacheDbPath);

			setAgentDir(agentDir);
			const isolatedModelsConfig = originalRelocate(modelsPath);
			const relocateSpy = vi
				.spyOn(ModelsConfigFile, "relocate")
				.mockImplementation(requestedPath =>
					requestedPath === undefined ? isolatedModelsConfig : originalRelocate(requestedPath),
				);
			restoreModelsConfigRelocate = () => relocateSpy.mockRestore();

			return {
				root,
				agentDir,
				provider,
				modelId,
				foreignProvider,
				foreignRowId: foreignRow.id,
				wrongRowId: wrongRow.id,
				selectedRowId: selectedRow.id,
				commandRowId: commandRow.id,
				commandMarker,
				preloadedRegistry,
				cleanup,
			};
		} catch (error) {
			await cleanup();
			throw error;
		}
	}

	function ownedDiscoverySessionOptions(fixture: OwnedDiscoveryFixture, rowId: number, modelId = fixture.modelId) {
		return {
			cwd: fixture.root,
			agentDir: fixture.agentDir,
			enableMCP: false,
			enableLsp: false,
			workspaceTree: { rootPath: fixture.root, rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
			modelPattern: `${fixture.provider}/${modelId}`,
			credentialSelector: {
				provider: fixture.provider,
				selector: { kind: "id" as const, value: String(rowId) },
				raw: `${fixture.provider}/id:${rowId}`,
			},
		};
	}

	function spyOnCacheAdmissions(results: boolean[]) {
		const admit = ModelRegistry.prototype.admitCachedProviderForStoredLiteralCredential;
		return vi
			.spyOn(ModelRegistry.prototype, "admitCachedProviderForStoredLiteralCredential")
			.mockImplementation(function (this: ModelRegistry, provider, selector) {
				const admitted = admit.call(this, provider, selector);
				results.push(admitted);
				return admitted;
			});
	}

	async function assertOwnedCachedModelNotFound(
		fixture: OwnedDiscoveryFixture,
		rowId: number,
		modelId: string,
		expectedAdmission: boolean,
	): Promise<void> {
		const admissions: boolean[] = [];
		let providerRequests = 0;
		let session: { dispose(): Promise<void> } | undefined;
		try {
			using _admissions = spyOnCacheAdmissions(admissions);
			using _blockedFetch = hookFetch(() => {
				providerRequests += 1;
				return Promise.reject(new Error("provider request"));
			});
			const result = await createAgentSession(ownedDiscoverySessionOptions(fixture, rowId, modelId));
			session = result.session;
			expect(admissions).toEqual([expectedAdmission]);
			expect(result.session.model).toBeUndefined();
			expect(result.modelFallbackMessage).toBe(`Model "${fixture.provider}/${modelId}" not found`);
			expect(providerRequests).toBe(0);
		} finally {
			await session?.dispose();
			await fixture.cleanup();
		}
	}

	test("uses the machine-global default selector and its effective suffix for a fresh session", async () => {
		// Given a durable machine-global B selector
		await Bun.write(
			path.join(tempDir, "config.yml"),
			"modelRoles:\n  default: runtime-provider/runtime-global-b:high\n",
		);
		const settings = await Settings.init({ cwd: tempDir, agentDir: tempDir });

		// When a fresh session starts without an explicit model
		const { session } = await createAgentSession({ ...buildSessionOptions(), settings });

		// Then it consumes both the global model and effective thinking suffix
		expect(settings.getGlobal("modelRoles")).toEqual({
			default: "runtime-provider/runtime-global-b:high",
		});
		expect(session.model?.id).toBe("runtime-global-b");
		expect(session.thinkingLevel).toBe(Effort.High);
		await session.dispose();
	});

	test("uses project default role C instead of machine-global B for a fresh session", async () => {
		// Given global B and a project-scoped C override
		await Bun.write(
			path.join(tempDir, "config.yml"),
			"modelRoles:\n  default: runtime-provider/runtime-global-b:high\n",
		);
		await Bun.write(
			path.join(tempDir, ".gjc", "config.yml"),
			"modelRoles:\n  default: runtime-provider/runtime-policy-c:low\n",
		);
		const settings = await Settings.init({ cwd: tempDir, agentDir: tempDir });

		// When a fresh project session starts without an explicit model
		const { session } = await createAgentSession({ ...buildSessionOptions(), settings });

		// Then project C and its suffix outrank global B
		expect(settings.getGlobal("modelRoles")).toEqual({
			default: "runtime-provider/runtime-global-b:high",
		});
		expect(settings.getModelRole("default")).toBe("runtime-provider/runtime-policy-c:low");
		expect(session.model?.id).toBe("runtime-policy-c");
		expect(session.thinkingLevel).toBe(Effort.Low);
		await session.dispose();
	});

	test("restores resumed transcript C instead of machine-global B", async () => {
		// Given global B and a resumed transcript that records C with medium thinking
		await Bun.write(
			path.join(tempDir, "config.yml"),
			"modelRoles:\n  default: runtime-provider/runtime-global-b:high\n",
		);
		const settings = await Settings.init({ cwd: tempDir, agentDir: tempDir });
		const sessionManager = SessionManager.inMemory(tempDir);
		sessionManager.appendModelChange("runtime-provider/runtime-policy-c", "default");
		sessionManager.appendThinkingLevelChange(Effort.Medium);

		// When the recorded transcript resumes without an explicit model
		const { session } = await createAgentSession({ ...buildSessionOptions(undefined, sessionManager), settings });

		// Then transcript C and its recorded thinking level outrank global B
		expect(settings.getGlobal("modelRoles")).toEqual({
			default: "runtime-provider/runtime-global-b:high",
		});
		expect(session.model?.id).toBe("runtime-policy-c");
		expect(session.thinkingLevel).toBe(Effort.Medium);
		await session.dispose();
	});

	/** Makes `provider` refreshable and registers `modelId` only once it is refreshed. */
	function stubDiscoveredCatalog(provider: string, modelId: string) {
		const registry = modelRegistry;
		authStorage.setRuntimeApiKey(provider, "test-key");
		const refreshable = vi.spyOn(registry, "getRefreshableProviders").mockReturnValue([provider]);
		const refresh = vi.spyOn(registry, "refreshProvider").mockImplementation(async providerId => {
			registry.registerProvider(providerId, {
				baseUrl: "http://127.0.0.1:9/v1",
				apiKey: "RUNTIME_KEY",
				api: "openai-completions",
				models: [
					{
						id: modelId,
						name: "Discovered Catalog Model",
						reasoning: false,
						input: ["text"],
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
						contextWindow: 128000,
						maxTokens: 8192,
					},
				],
			});
		});
		return {
			refresh,
			[Symbol.dispose]() {
				refresh.mockRestore();
				refreshable.mockRestore();
			},
		};
	}

	function savedModelSession(selector: string): SessionManager {
		const sessionManager = SessionManager.inMemory(tempDir);
		sessionManager.appendModelChange(selector, "default");
		return sessionManager;
	}

	for (const modelId of ["namespace/catalog-model", "catalog-model"]) {
		test(`restores a CLI-owned discovered model with id ${modelId}`, async () => {
			const provider = "runtime-catalog";
			using catalog = stubDiscoveredCatalog(provider, modelId);

			const { session, modelFallbackMessage } = await createAgentSession({
				...buildSessionOptions(undefined, savedModelSession(`${provider}/${modelId}`)),
				settings: Settings.isolated(),
				modelRegistryStartupMutation: { owner: "cli-root", onAttempt: () => {} },
			});
			try {
				expect(session.model).toMatchObject({ provider, id: modelId });
				expect(modelFallbackMessage).toBeUndefined();
				expect(catalog.refresh).toHaveBeenCalled();
			} finally {
				await session.dispose();
			}
		});
	}

	for (const optedIn of [true, false]) {
		test(`caller-owned registry ${optedIn ? "refreshes" : "does not refresh"} a missing saved provider ${optedIn ? "when opted in" : "by default"}`, async () => {
			const provider = "runtime-catalog";
			const modelId = "catalog-model";
			const credentialSessionId = "saved-model-scope";
			using catalog = stubDiscoveredCatalog(provider, modelId);
			using registryDispose = vi.spyOn(modelRegistry, "dispose");

			const { session, modelFallbackMessage } = await createAgentSession({
				...buildSessionOptions(undefined, savedModelSession(`${provider}/${modelId}`)),
				settings: Settings.isolated({ modelRoles: { default: `${provider}/${modelId}` } }),
				credentialSessionId,
				...(optedIn ? { refreshSavedModelProviders: true } : {}),
			});
			try {
				if (optedIn) {
					expect(session.model).toMatchObject({ provider, id: modelId });
					expect(modelFallbackMessage).toBeUndefined();
					expect(catalog.refresh).toHaveBeenCalledTimes(1);
					expect(catalog.refresh).toHaveBeenCalledWith(provider, "online-if-uncached", credentialSessionId);
				} else {
					expect(session.model?.provider).not.toBe(provider);
					expect(catalog.refresh).not.toHaveBeenCalled();
				}
			} finally {
				await session.dispose();
			}
			expect(registryDispose).not.toHaveBeenCalled();
		});
	}

	for (const startup of ["explicit model", "useCurrentDefault"] as const) {
		test(`caller-owned saved-provider opt-in neither admits nor refreshes for ${startup}`, async () => {
			const provider = "runtime-catalog";
			const modelId = "catalog-model";
			using catalog = stubDiscoveredCatalog(provider, modelId);
			using admission = vi.spyOn(modelRegistry, "admitCachedProviderForStoredLiteralCredential");

			const { session } = await createAgentSession({
				...buildSessionOptions(
					startup === "explicit model" ? `${provider}/${modelId}` : undefined,
					savedModelSession(`${provider}/${modelId}`),
				),
				settings: Settings.isolated(
					startup === "useCurrentDefault" ? { "session.resumeModelBehavior": "useCurrentDefault" } : {},
				),
				credentialSessionId: "saved-model-scope",
				refreshSavedModelProviders: true,
			});
			try {
				expect(session.model?.provider).not.toBe(provider);
				expect(catalog.refresh).not.toHaveBeenCalled();
				expect(admission).not.toHaveBeenCalled();
			} finally {
				await session.dispose();
			}
		});
	}

	for (const outcome of ["available", "offline"] as const) {
		test(`a pinned resume discards another account's discovered models when the selected catalog is ${outcome}`, async () => {
			const fixture = await seedOwnedDiscoveryFixture("wrong");
			const registry = fixture.preloadedRegistry!;
			const { provider, modelId } = fixture;
			const requests: boolean[] = [];
			using _fetch = hookFetch((_input, init) => {
				requests.push(new Headers(init?.headers).get("Authorization") === "Bearer fixture-literal-selected");
				if (outcome === "offline") return Promise.reject(new Error("fixture offline"));
				return Response.json({ data: [{ id: "selected-only" }] });
			});
			try {
				expect(registry.find(provider, modelId)).toBeDefined();
				const { session } = await createAgentSession({
					...buildSessionOptions(undefined, savedModelSession(`${provider}/${modelId}`)),
					...ownedDiscoverySessionOptions(fixture, fixture.selectedRowId),
					modelPattern: undefined,
					modelRegistry: registry,
					settings: Settings.isolated(),
					refreshSavedModelProviders: true,
				});
				try {
					expect(requests).toEqual([true]);
					expect(registry.find(provider, modelId, session.credentialSessionId)).toBeUndefined();
					expect(session.model?.id).toBe(outcome === "available" ? "selected-only" : undefined);
				} finally {
					await session.dispose();
				}
			} finally {
				await fixture.cleanup();
			}
		});
	}

	test("credential preflight failure in a fallback does not abort a usable head", async () => {
		const fixture = await seedOwnedDiscoveryFixture("wrong");
		const registry = fixture.preloadedRegistry!;
		try {
			registerRuntimeProvider(registry);
			const head = "runtime-provider/runtime-model";
			const manager = savedModelSession(head);
			manager.appendConfiguredModelChain({
				role: "default",
				entries: [head, `${fixture.provider}/${fixture.modelId}`],
				origin: "model_selection",
				explicitHead: true,
			});
			using _fetch = hookFetch(() => Promise.reject(new Error("offline")));
			using failure = vi
				.spyOn(registry, "getApiKeyForProvider")
				.mockRejectedValueOnce(new Error("credential unavailable"));
			const { session } = await createAgentSession({
				...buildSessionOptions(undefined, manager),
				...ownedDiscoverySessionOptions(fixture, fixture.selectedRowId),
				modelPattern: undefined,
				modelRegistry: registry,
				settings: Settings.isolated(),
				refreshSavedModelProviders: true,
			});
			try {
				expect(failure.mock.calls[0]?.[0]).toBe(fixture.provider);
				expect(session.model?.id).toBe("runtime-model");
			} finally {
				await session.dispose();
			}
		} finally {
			await fixture.cleanup();
		}
	});

	test("AUTO discovery skips a previous row bound to a different origin", async () => {
		const fixture = await seedOwnedDiscoveryFixture("wrong");
		const registry = fixture.preloadedRegistry!;
		const auth = registry.authStorage;
		const scope = "origin-switch";
		const provider = fixture.provider;
		try {
			await auth.set(provider, [
				{ type: "api_key", key: "previous", origin: "https://previous.invalid" },
				{ type: "api_key", key: "current", origin: "https://owned-discovery.example.test" },
			]);
			auth.setSessionCredentialAuto(provider, scope);
			expect(await auth.getApiKey(provider, scope, { baseUrl: "https://previous.invalid/v1" })).toBe("previous");
			auth.setConfigApiKey(provider, "env-fallback", { envSourced: true, owner: registry.getAuthStorageOwner() });
			const requests: boolean[] = [];
			using _fetch = hookFetch((_input, init) => {
				requests.push(new Headers(init?.headers).get("Authorization") === "Bearer current");
				return Response.json({ data: [{ id: "current-model" }] });
			});
			await registry.refreshProvider(provider, "online", scope);
			expect(requests).toEqual([true]);
		} finally {
			await fixture.cleanup();
		}
	});

	test("AUTO discovery honors an override after OAuth affinity was established", async () => {
		const fixture = await seedOwnedDiscoveryFixture("wrong");
		const registry = fixture.preloadedRegistry!;
		const auth = registry.authStorage;
		const scope = "auto-fixture";
		const provider = fixture.provider;
		try {
			await auth.set(provider, [
				{ type: "oauth", access: "fixture-access", refresh: "fixture-refresh", expires: Date.now() + 3600000 },
			]);
			auth.setSessionCredentialAuto(provider, scope);
			expect(await auth.getApiKey(provider, scope)).toBe("fixture-access");
			expect(auth.getSessionCredentialRowId(provider, scope)).toBeDefined();
			auth.setRuntimeApiKey(provider, "fixture-override");
			const requests: boolean[] = [];
			using _fetch = hookFetch((_input, init) => {
				requests.push(new Headers(init?.headers).get("Authorization") === "Bearer fixture-override");
				return Response.json({ data: [{ id: "override-model" }] });
			});
			await registry.refreshProvider(provider, "online", scope);
			expect(requests).toEqual([true]);
		} finally {
			await fixture.cleanup();
		}
	});

	for (const envSourced of [false, true])
		test(`replayed AUTO rechecks rows primed by the masked global account (env override: ${envSourced})`, async () => {
			const fixture = await seedOwnedDiscoveryFixture("selected", true);
			const registry = fixture.preloadedRegistry!;
			const { provider, modelId } = fixture;
			try {
				const auth = registry.authStorage;
				if (envSourced) expect(await auth.peekApiKey(provider)).toBe("fixture-literal-wrong");
				auth.setRuntimeCredentialSelector(provider, { kind: "id", value: String(fixture.selectedRowId) });
				const manager = savedModelSession(`${provider}/${modelId}`);
				// Use a stable scope: AUTO ranks stored rows by scope, not by insertion order.
				const credentialSessionId = "auto-scope";
				await auth.getApiKey(provider, credentialSessionId, {
					credentialSelector: { kind: "id", value: String(fixture.wrongRowId) },
				});
				expect(auth.getSessionCredentialRowId(provider, credentialSessionId)).toBe(fixture.wrongRowId);
				if (envSourced)
					auth.setConfigApiKey(provider, "fixture-env", { envSourced, owner: registry.getAuthStorageOwner() });
				manager.appendCustomEntry("auth-credential-pin", {
					v: 1,
					provider,
					scopeId: credentialSessionId,
					pin: { auto: true },
				});
				const requests: boolean[] = [];
				using _fetch = hookFetch((_input, init) => {
					requests.push(new Headers(init?.headers).get("Authorization") === "Bearer fixture-literal-wrong");
					return Response.json({ data: [{ id: "auto-only" }] });
				});
				const { session } = await createAgentSession({
					...buildSessionOptions(undefined, manager),
					credentialSessionId,
					modelRegistry: registry,
					settings: Settings.isolated(),
					refreshSavedModelProviders: true,
				});
				try {
					expect(auth.hasSessionCredentialAuto(provider, session.credentialSessionId)).toBe(true);
					expect(requests).toEqual([true]);
					expect(session.model?.id).toBe("auto-only");
				} finally {
					await session.dispose();
				}
			} finally {
				await fixture.cleanup();
			}
		});

	test("a matching pin retains verified live rows even if the disk cache disappears", async () => {
		const fixture = await seedOwnedDiscoveryFixture("wrong");
		const registry = fixture.preloadedRegistry!;
		try {
			await fs.promises.unlink(path.join(fixture.agentDir, "models.db"));
			using refresh = vi.spyOn(registry, "refreshProvider");
			using _fetch = hookFetch(() => Promise.reject(new Error("offline")));
			const { session } = await createAgentSession({
				...buildSessionOptions(undefined, savedModelSession(`${fixture.provider}/${fixture.modelId}`)),
				...ownedDiscoverySessionOptions(fixture, fixture.wrongRowId),
				modelPattern: undefined,
				modelRegistry: registry,
				settings: Settings.isolated(),
				refreshSavedModelProviders: true,
			});
			try {
				expect(session.model?.id).toBe(fixture.modelId);
				expect(refresh).not.toHaveBeenCalled();
			} finally {
				await session.dispose();
			}
		} finally {
			await fixture.cleanup();
		}
	});

	test("saved-model cleanup waits for an in-flight refresh and discards the rows it publishes", async () => {
		const fixture = await seedOwnedDiscoveryFixture("wrong");
		const registry = fixture.preloadedRegistry!;
		const { provider, modelId } = fixture;
		const scope = "in-flight-cleanup";
		const foreignScope = "in-flight-foreign";
		const foreignRequest = Promise.withResolvers<void>();
		const releaseForeign = Promise.withResolvers<void>();
		const authorizations: Array<string | null> = [];
		const order: string[] = [];
		try {
			registry.authStorage.setSessionCredentialSelector(scope, provider, {
				kind: "id",
				value: String(fixture.selectedRowId),
			});
			registry.authStorage.setSessionCredentialSelector(foreignScope, provider, {
				kind: "id",
				value: String(fixture.wrongRowId),
			});
			using _fetch = hookFetch(async (_input, init) => {
				authorizations.push(new Headers(init?.headers).get("Authorization"));
				foreignRequest.resolve();
				await releaseForeign.promise;
				return Response.json({ data: [{ id: modelId }] });
			});
			// Another context's refresh is already in flight when the resumed scope cleans up.
			const foreignRefresh = registry.refreshProvider(provider, "online", foreignScope).then(() => {
				order.push("foreign refresh");
			});
			await foreignRequest.promise;
			const cleanup = registry.invalidateUnscopedSavedModels(provider, scope).then(() => {
				order.push("cleanup");
			});
			releaseForeign.resolve();
			await Promise.all([foreignRefresh, cleanup]);
			expect(authorizations).toEqual(["Bearer fixture-literal-wrong"]);
			expect(order).toEqual(["foreign refresh", "cleanup"]);
			expect(registry.find(provider, modelId)).toBeUndefined();
		} finally {
			releaseForeign.resolve();
			await fixture.cleanup();
		}
	});

	for (const mode of ["chain", "single", "offline", "reload"] as const)
		test(`a refresh after cleanup cannot replace the resumed account's model (${mode})`, async () => {
			const fixture = await seedOwnedDiscoveryFixture("wrong");
			const registry = fixture.preloadedRegistry!;
			const { provider, modelId } = fixture;
			const foreignScope = "restore-foreign";
			const authorizations: Array<string | null> = [];
			let foreignRefresh: Promise<void> | undefined;
			try {
				registry.authStorage.setSessionCredentialSelector(foreignScope, provider, {
					kind: "id",
					value: String(fixture.wrongRowId),
				});
				using _fetch = hookFetch((_input, init) => {
					if (String(_input) !== "https://owned-discovery.example.test/v1/models")
						return new Response(null, { status: 404 });
					const authorization = new Headers(init?.headers).get("Authorization");
					authorizations.push(authorization);
					// The foreign account lists the saved model; the resumed account does not.
					const id = authorization === "Bearer fixture-literal-wrong" ? modelId : "selected-only";
					return Response.json({ data: [{ id }] });
				});
				const cleanup = registry.invalidateUnscopedSavedModels.bind(registry);
				using _cleanup = vi
					.spyOn(registry, "invalidateUnscopedSavedModels")
					.mockImplementation(async (providerId, scope) => {
						const removed = await cleanup(providerId, scope);
						// Admitted after cleanup, before the missing-model check and restore.
						foreignRefresh ??=
							mode === "reload"
								? registry.refresh("online", scope)
								: mode === "offline"
									? registry.refreshProvider(provider, "offline", scope)
									: registry.refreshProvider(provider, "online", foreignScope);
						return removed;
					});
				// A single missing head needs late recovery, unlike a chain with a usable tail.
				const head = `${provider}/${modelId}`;
				const manager = savedModelSession(head);
				if (mode !== "single")
					manager.appendConfiguredModelChain({
						role: "default",
						entries: [head, `${provider}/selected-only`],
						origin: "model_selection",
						explicitHead: true,
					});
				const { session } = await createAgentSession({
					...buildSessionOptions(undefined, manager),
					...ownedDiscoverySessionOptions(fixture, fixture.selectedRowId),
					modelPattern: undefined,
					modelRegistry: registry,
					settings: Settings.isolated(),
					refreshSavedModelProviders: true,
				});
				try {
					expect(foreignRefresh).toBeDefined();
					expect(session.model?.id).toBe("selected-only");
					await foreignRefresh;
					// The session's own discovery ran during the reservation; the foreign one after it.
					const selected = "Bearer fixture-literal-selected";
					const wrong = "Bearer fixture-literal-wrong";
					expect(authorizations).toEqual(
						{
							chain: [selected, wrong],
							single: [selected, wrong, selected],
							offline: [selected],
							reload: [selected, selected],
						}[mode],
					);
				} finally {
					await session.dispose();
				}
			} finally {
				await foreignRefresh?.catch(() => undefined);
				await fixture.cleanup();
			}
		});

	test("saved-model reservations admit same-scope discovery and serialize other scopes", async () => {
		const fixture = await seedOwnedDiscoveryFixture("wrong");
		const registry = fixture.preloadedRegistry!;
		const { provider } = fixture;
		let requests = 0;
		const events: string[] = [];
		const releases: Array<() => void> = [];
		try {
			using _fetch = hookFetch(() => {
				requests += 1;
				return Response.json({ data: [] });
			});
			const releaseA = await registry.reserveSavedModelRestore("scope-a");
			releases.push(releaseA);
			const foreign = registry.refreshProvider(provider, "online", "scope-x").then(() => {
				events.push("foreign refresh");
			});
			const reservationB = registry.reserveSavedModelRestore("scope-b").then(release => {
				releases.push(release);
				events.push("reservation b");
				return release;
			});
			// The holder's own discovery never waits on its reservation.
			await registry.refreshProvider(provider, "online", "scope-a");
			expect(requests).toBe(1);
			expect(events).toEqual([]);
			releaseA();
			const releaseB = await reservationB;
			releaseB();
			await foreign;
			expect(events).toContain("reservation b");
			expect(events).toContain("foreign refresh");
			expect(requests).toBe(2);
		} finally {
			for (const release of releases) release();
			await fixture.cleanup();
		}
	});

	test("a failed opt-in resume releases its reservation and drains deferred reloads even if one fails", async () => {
		const accepted: Array<() => void> = [];
		using _presets = capturePresetPublications(accepted);
		const fixture = await seedOwnedDiscoveryFixture("wrong");
		const registry = fixture.preloadedRegistry!;
		const { provider, modelId } = fixture;
		try {
			using _fetch = hookFetch(() => Response.json({ data: [] }));
			const reserve = registry.reserveSavedModelRestore.bind(registry);
			let reserved = false;
			const reader = Settings.isolated();
			using reads = vi.spyOn(reader, "get");
			using warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
			using reload = vi.spyOn(ConfigFile.prototype, "getMtimeMs");
			using _reserve = vi.spyOn(registry, "reserveSavedModelRestore").mockImplementation(async scope => {
				const release = await reserve(scope);
				reserved = true;
				reload.mockImplementationOnce(() => {
					throw new Error("fixture reload failure");
				});
				registry.setScopedSettings(reader);
				accepted[0]!();
				expect(reads).not.toHaveBeenCalled();
				return release;
			});
			const profiles = registry.getModelProfiles.bind(registry);
			using _profiles = vi.spyOn(registry, "getModelProfiles").mockImplementation(() => {
				if (reserved) throw new Error("fixture startup failure");
				return profiles();
			});
			await expect(
				createAgentSession({
					...buildSessionOptions(undefined, savedModelSession(`${provider}/${modelId}`)),
					...ownedDiscoverySessionOptions(fixture, fixture.selectedRowId),
					modelPattern: undefined,
					modelRegistry: registry,
					settings: Settings.isolated(),
					refreshSavedModelProviders: true,
				}),
			).rejects.toThrow("fixture startup failure");
			expect(reserved).toBe(true);
			expect(warn.mock.calls.some(([message]) => message === "deferred model catalog reload failed")).toBe(true);
			// The preset still published against the swapped settings after the first reload failed.
			expect(reads).toHaveBeenCalled();
			// A leaked reservation would leave this other-context refresh waiting forever.
			await registry.refreshProvider(provider, "online", "after-failure");
		} finally {
			await fixture.cleanup();
		}
	});

	// Captures the real preset-publication callback each registry hands to the background refresher.
	function capturePresetPublications(accepted: Array<() => void>) {
		return vi
			.spyOn(modelPresetRegistryModule, "refreshModelPresetRegistryInBackground")
			.mockImplementation((_dependencies, onAccepted) => {
				if (onAccepted) accepted.push(onAccepted);
				return async () => {};
			});
	}

	test("preset publication and scoped settings wait through nested saved-model selection", async () => {
		const accepted: Array<() => void> = [];
		using _presets = capturePresetPublications(accepted);
		const fixture = await seedOwnedDiscoveryFixture("wrong");
		const registry = fixture.preloadedRegistry!;
		const scope = "selected";
		try {
			registry.authStorage.setSessionCredentialSelector(scope, fixture.provider, {
				kind: "id",
				value: String(fixture.selectedRowId),
			});
			const release = await registry.reserveSavedModelRestore(scope);
			const inner = await registry.reserveSavedModelRestore(scope);
			const reader = Settings.isolated();
			using reads = vi.spyOn(reader, "get");
			using _fetch = hookFetch(() => Response.json({ data: [{ id: "selected-only" }] }));
			await registry.invalidateUnscopedSavedModels(fixture.provider, scope);
			using reloads = vi.spyOn(ConfigFile.prototype, "getMtimeMs");
			try {
				accepted[0]!();
				registry.setScopedSettings(reader);
				inner();
				await registry.refreshProvider(fixture.provider, "online", scope);
				expect(registry.find(fixture.provider, fixture.modelId)).toBeUndefined();
				expect(registry.find(fixture.provider, "selected-only")?.id).toBe("selected-only");
				expect(reloads).not.toHaveBeenCalled();
				expect(reads).not.toHaveBeenCalled();
			} finally {
				inner();
				release();
			}
			// The preset and settings each reload, with the latter remaining synchronous outside a reservation.
			expect(reloads.mock.calls.length).toBeGreaterThanOrEqual(2);
			expect(reads).toHaveBeenCalled();
			reads.mockClear();
			registry.setScopedSettings(reader);
			expect(reads).toHaveBeenCalled();
		} finally {
			await fixture.cleanup();
		}
	});

	test("cold AUTO cleanup binds the session account before discovery even without dynamic rows", async () => {
		const provider = "openrouter";
		const modelId = "fictional/cold-model";
		const scope = "cold-auto";
		await authStorage.set(provider, [
			{ type: "api_key", key: "fixture-first" },
			{ type: "api_key", key: "fixture-second" },
		]);
		authStorage.setSessionCredentialAuto(provider, scope);
		expect(authStorage.getSessionCredentialRowId(provider, scope)).toBeUndefined();
		const requests: string[] = [];
		using _fetch = hookFetch((input, init) => {
			const url = input instanceof Request ? input.url : String(input);
			if (url !== "https://openrouter.ai/api/v1/models") return Promise.reject(new Error("unexpected request"));
			requests.push(new Headers(init?.headers).get("Authorization") ?? "");
			return Response.json({ data: [{ id: modelId, supported_parameters: ["tools"] }] });
		});
		await modelRegistry.invalidateUnscopedSavedModels(provider, scope);
		expect(authStorage.getSessionCredentialRowId(provider, scope)).toBeDefined();
		await modelRegistry.refreshProvider(provider, "online-if-uncached", scope);
		expect(requests).toEqual([`Bearer ${await modelRegistry.getApiKeyForProvider(provider, scope)}`]);
		expect(modelRegistry.find(provider, modelId, scope)).toBeDefined();
	});

	test("credential preflight warnings omit selector-bearing error messages", async () => {
		const fixture = await seedOwnedDiscoveryFixture("wrong");
		const registry = fixture.preloadedRegistry!;
		const selector = "account:fixture-person@example.invalid";
		try {
			using warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
			using _peek = vi
				.spyOn(registry.authStorage, "peekApiKey")
				.mockRejectedValueOnce(new Error(`Credential ${selector} is unavailable`));
			using _fetch = hookFetch(() => Promise.reject(new Error("offline")));
			await registry.refreshProvider(fixture.provider, "online");
			const preflight = warn.mock.calls.filter(
				([message]) => message === "model discovery credential preflight failed",
			);
			expect(preflight).toEqual([
				["model discovery credential preflight failed", { provider: fixture.provider, errorName: "Error" }],
			]);
			expect(JSON.stringify(warn.mock.calls)).not.toContain(selector);
		} finally {
			await fixture.cleanup();
		}
	});

	for (const provider of [undefined, ""])
		test(`an unqualified selector (${JSON.stringify(provider)}) cannot start discovery through the default account`, async () => {
			using catalog = stubDiscoveredCatalog("runtime-catalog", "catalog-model");
			await expect(
				createAgentSession({
					...buildSessionOptions(undefined, savedModelSession("runtime-catalog/catalog-model")),
					settings: Settings.isolated(),
					credentialSelector: {
						provider,
						selector: { kind: "account", value: "fixture-account" },
						raw: "account:fixture-account",
					},
					refreshSavedModelProviders: true,
				}),
			).rejects.toThrow("requires a resolved model or an explicit provider prefix");
			expect(catalog.refresh).not.toHaveBeenCalled();
		});

	test("rechecks a recovered saved chain after startup extensions register its model", async () => {
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"modelProfile.default": "codex-medium",
		});
		authStorage.setRuntimeApiKey("openai-codex", "test-key");
		const sessionManager = SessionManager.inMemory(tempDir);
		sessionManager.appendModelChange("late-provider/late-model", "default");

		const { session, modelFallbackMessage } = await createAgentSession({
			...buildSessionOptions(undefined, sessionManager),
			settings,
			extensions: [
				api => {
					api.registerProvider("late-provider", {
						baseUrl: "http://127.0.0.1:9/v1",
						apiKey: "LATE_KEY",
						api: "openai-completions",
						models: [
							{
								id: "late-model",
								name: "Late Model",
								reasoning: false,
								input: ["text"],
								cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
								contextWindow: 128000,
								maxTokens: 8192,
							},
						],
					});
				},
			],
		});

		expect(session.model).toMatchObject({ provider: "late-provider", id: "late-model" });
		expect(modelFallbackMessage).toBeUndefined();
		await session.dispose();
	});

	test("resolves explicit modelPattern after runtime providers are available", async () => {
		const { session, modelFallbackMessage } = await createAgentSession(
			buildSessionOptions("runtime-provider/runtime-model"),
		);

		expect(session.model).toBeDefined();
		expect(session.model?.provider).toBe("runtime-provider");
		expect(session.model?.id).toBe("runtime-model");
		expect(modelFallbackMessage).toBeUndefined();
		await session.dispose();
	});

	test("does not silently fallback when explicit modelPattern is unresolved", async () => {
		const { session, modelFallbackMessage } = await createAgentSession(
			buildSessionOptions("missing-provider/missing-model"),
		);

		expect(session.model).toBeUndefined();
		expect(modelFallbackMessage).toBe('Model "missing-provider/missing-model" not found');
		await session.dispose();
	});

	test("owned registry credential-scoped cache startup selects before background fetch", async () => {
		const fixture = await seedOwnedDiscoveryFixture();
		const events: string[] = [];
		const backgroundCatalogSnapshots: boolean[] = [];
		let startupFetches = 0;
		let session: { model: Model | undefined; dispose(): Promise<void> } | undefined;
		let assertionFailure: unknown;
		const originalGetAll = ModelRegistry.prototype.getAll;
		const originalRefreshInBackground = ModelRegistry.prototype.refreshInBackground;

		try {
			using _catalogEvents = vi.spyOn(ModelRegistry.prototype, "getAll").mockImplementation(function (
				this: ModelRegistry,
			) {
				const models = originalGetAll.call(this);
				if (
					models.some(model => model.provider === fixture.provider && model.id === fixture.modelId) &&
					!events.includes("catalog:target-visible")
				) {
					events.push("catalog:target-visible");
				}
				return models;
			});
			using _backgroundEvents = vi
				.spyOn(ModelRegistry.prototype, "refreshInBackground")
				.mockImplementation(function (this: ModelRegistry, strategy) {
					events.push("background:start");
					backgroundCatalogSnapshots.push(this.find(fixture.provider, fixture.modelId) !== undefined);
					return originalRefreshInBackground.call(this, strategy);
				});
			using _blockedStartupFetch = hookFetch(() => {
				startupFetches += 1;
				events.push("provider:fetch");
				throw new Error("owned startup must not contact the provider before model resolution");
			});

			const result = await createAgentSession({
				cwd: fixture.root,
				agentDir: fixture.agentDir,
				disableExtensionDiscovery: true,
				extensions: [],
				skills: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				enableMCP: false,
				enableLsp: false,
				workspaceTree: {
					rootPath: fixture.root,
					rendered: "",
					truncated: false,
					totalLines: 0,
					agentsMdFiles: [],
				},
				toolNames: [],
				rules: [],
				modelPattern: `${fixture.provider}/${fixture.modelId}`,
				credentialSelector: {
					provider: fixture.provider,
					selector: { kind: "id", value: String(fixture.selectedRowId) },
					raw: `${fixture.provider}/id:${fixture.selectedRowId}`,
				},
			});
			session = result.session;
			await Bun.sleep(0);
			events.push(session.model ? "model:selected" : "model:not-found");

			expect(session.model).toMatchObject({ provider: fixture.provider, id: fixture.modelId });
			expect(result.modelFallbackMessage).toBeUndefined();
			expect(backgroundCatalogSnapshots).toEqual([]);
			expect(startupFetches).toBe(0);
			const catalogVisible = events.indexOf("catalog:target-visible");
			const modelSelected = events.indexOf("model:selected");
			expect(catalogVisible).toBeGreaterThanOrEqual(0);
			expect(modelSelected).toBeGreaterThan(catalogVisible);
		} catch (error) {
			assertionFailure = error;
		} finally {
			await session?.dispose();
			await fixture.cleanup();
		}

		expect(fs.existsSync(fixture.root)).toBe(false);
		if (assertionFailure !== undefined) throw assertionFailure;
	});

	test("owned registry credential-scoped cache startup does not execute a command selector", async () => {
		const fixture = await seedOwnedDiscoveryFixture();
		let session: { model: Model | undefined; dispose(): Promise<void> } | undefined;
		let assertionFailure: unknown;

		try {
			const commandAuth = await AuthStorage.create(getAgentDbPath(fixture.agentDir));
			try {
				expect(
					commandAuth.getStoredLiteralApiKeyEvidenceGeneration(fixture.provider, {
						kind: "id",
						value: String(fixture.commandRowId),
					}),
				).toBeUndefined();
			} finally {
				commandAuth.close();
			}
			using _blockedStartupFetch = hookFetch(() => {
				throw new Error("command credential guard must remain offline");
			});
			const result = await createAgentSession({
				cwd: fixture.root,
				agentDir: fixture.agentDir,
				disableExtensionDiscovery: true,
				extensions: [],
				skills: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				enableMCP: false,
				enableLsp: false,
				workspaceTree: {
					rootPath: fixture.root,
					rendered: "",
					truncated: false,
					totalLines: 0,
					agentsMdFiles: [],
				},
				toolNames: [],
				rules: [],
				modelPattern: `${fixture.provider}/${fixture.modelId}`,
				credentialSelector: {
					provider: fixture.provider,
					selector: { kind: "id", value: String(fixture.commandRowId) },
					raw: `${fixture.provider}/id:${fixture.commandRowId}`,
				},
			});
			session = result.session;
			await Bun.sleep(0);

			expect(fs.existsSync(fixture.commandMarker)).toBe(false);
			expect(session.model).toBeUndefined();
			expect(result.modelFallbackMessage).toBe(`Model "${fixture.provider}/${fixture.modelId}" not found`);
		} catch (error) {
			assertionFailure = error;
		} finally {
			await session?.dispose();
			await fixture.cleanup();
		}

		expect(fs.existsSync(fixture.root)).toBe(false);
		if (assertionFailure !== undefined) throw assertionFailure;
	});

	test("owned registry provider-mismatched selector suppresses background refresh", async () => {
		const fixture = await seedOwnedDiscoveryFixture();
		const admissions: boolean[] = [];
		let backgroundRefreshes = 0;
		let providerRequests = 0;
		let session: { dispose(): Promise<void> } | undefined;
		try {
			const foreignAuth = await AuthStorage.create(getAgentDbPath(fixture.agentDir));
			try {
				expect(
					foreignAuth.getStoredLiteralApiKeyEvidenceGeneration(fixture.foreignProvider, {
						kind: "id",
						value: String(fixture.foreignRowId),
					}),
				).toBeDefined();
			} finally {
				foreignAuth.close();
			}
			using _admissions = spyOnCacheAdmissions(admissions);
			using _backgroundRefresh = vi.spyOn(ModelRegistry.prototype, "refreshInBackground").mockImplementation(() => {
				backgroundRefreshes += 1;
			});
			using _blockedFetch = hookFetch(() => {
				providerRequests += 1;
				return Promise.reject(new Error("provider request"));
			});
			const result = await createAgentSession({
				...ownedDiscoverySessionOptions(fixture, fixture.foreignRowId),
				credentialSelector: {
					provider: fixture.foreignProvider,
					selector: { kind: "id", value: String(fixture.foreignRowId) },
					raw: `${fixture.foreignProvider}/id:${fixture.foreignRowId}`,
				},
			});
			session = result.session;
			expect(admissions).toEqual([]);
			expect(backgroundRefreshes).toBe(0);
			expect(result.session.model).toBeUndefined();
			expect(result.modelFallbackMessage).toBe(`Model "${fixture.provider}/${fixture.modelId}" not found`);
			expect(providerRequests).toBe(0);
		} finally {
			await session?.dispose();
			await fixture.cleanup();
		}
	});

	test("injected registry credential cache does not mutate shared catalog", async () => {
		const fixture = await seedOwnedDiscoveryFixture();
		const sharedAuth = await AuthStorage.create(getAgentDbPath(fixture.agentDir));
		const sharedRegistry = new ModelRegistry(sharedAuth, path.join(fixture.agentDir, "models.yml"));
		let providerRequests = 0;
		let session: { dispose(): Promise<void> } | undefined;
		try {
			expect(sharedRegistry.find(fixture.provider, fixture.modelId)).toBeUndefined();
			using _blockedFetch = hookFetch(() => {
				providerRequests += 1;
				return Promise.reject(new Error("provider request"));
			});
			const result = await createAgentSession({
				...ownedDiscoverySessionOptions(fixture, fixture.selectedRowId),
				modelRegistry: sharedRegistry,
			});
			session = result.session;
			expect(sharedRegistry.find(fixture.provider, fixture.modelId)).toBeUndefined();
			expect(result.session.model).toBeUndefined();
			expect(result.modelFallbackMessage).toBe(`Model "${fixture.provider}/${fixture.modelId}" not found`);
			expect(providerRequests).toBe(0);
		} finally {
			await session?.dispose();
			sharedAuth.close();
			await fixture.cleanup();
		}
	});

	test("owned registry wrong literal credential does not admit cached model", async () => {
		const fixture = await seedOwnedDiscoveryFixture();
		await assertOwnedCachedModelNotFound(fixture, fixture.wrongRowId, fixture.modelId, false);
	});

	test("owned registry matching cache keeps unknown model unresolved", async () => {
		const fixture = await seedOwnedDiscoveryFixture();
		await assertOwnedCachedModelNotFound(fixture, fixture.selectedRowId, "genuinely-unknown-model", true);
	});

	test("explicit selector rejects an existing dynamic model cached for another literal credential", async () => {
		const fixture = await seedOwnedDiscoveryFixture("wrong");
		const admissions: boolean[] = [];
		const sharedRegistry = fixture.preloadedRegistry;
		if (!sharedRegistry) throw new Error("Expected preloaded foreign-credential registry");
		let providerRequests = 0;
		let session: { dispose(): Promise<void> } | undefined;
		try {
			expect(sharedRegistry.find(fixture.provider, fixture.modelId)).toBeDefined();
			const discoveryStateBefore = sharedRegistry.getProviderDiscoveryState(fixture.provider);
			using _admissions = spyOnCacheAdmissions(admissions);
			using _blockedFetch = hookFetch(() => {
				providerRequests += 1;
				return Promise.reject(new Error("provider request"));
			});
			const result = await createAgentSession({
				...ownedDiscoverySessionOptions(fixture, fixture.selectedRowId, fixture.modelId),
				modelRegistry: sharedRegistry,
			});
			session = result.session;
			expect(admissions).toEqual([]);
			expect(sharedRegistry.find(fixture.provider, fixture.modelId)).toBeDefined();
			expect(sharedRegistry.getProviderDiscoveryState(fixture.provider)).toEqual(discoveryStateBefore);
			expect(result.session.model).toBeUndefined();
			expect(result.modelFallbackMessage).toBe(`Model "${fixture.provider}/${fixture.modelId}" not found`);
			expect(providerRequests).toBe(0);
		} finally {
			await session?.dispose();
			await fixture.cleanup();
		}
	});

	test("CLI root authority revalidates a pre-resolved dynamic model against the selected literal", async () => {
		const fixture = await seedOwnedDiscoveryFixture("wrong");
		const admissions: boolean[] = [];
		const rootRegistry = fixture.preloadedRegistry;
		if (!rootRegistry) throw new Error("Expected preloaded CLI-root registry");
		const preResolvedModel = rootRegistry.find(fixture.provider, fixture.modelId);
		if (!preResolvedModel) throw new Error("Expected pre-resolved foreign-credential model");
		let admissionAttempts = 0;
		let providerRequests = 0;
		let session: { dispose(): Promise<void> } | undefined;
		try {
			using _admissions = spyOnCacheAdmissions(admissions);
			using _blockedFetch = hookFetch(() => {
				providerRequests += 1;
				return Promise.reject(new Error("provider request"));
			});
			const result = await createAgentSession({
				...ownedDiscoverySessionOptions(fixture, fixture.selectedRowId, fixture.modelId),
				model: preResolvedModel,
				modelPattern: undefined,
				modelRegistry: rootRegistry,
				modelRegistryStartupMutation: {
					owner: "cli-root",
					onAttempt: () => {
						admissionAttempts += 1;
					},
				},
			});
			session = result.session;
			expect(admissionAttempts).toBe(1);
			expect(admissions).toEqual([false]);
			expect(rootRegistry.find(fixture.provider, fixture.modelId)).toBeDefined();
			expect(result.session.model).toBeUndefined();
			expect(result.modelFallbackMessage).toBe(`Model "${fixture.provider}/${fixture.modelId}" not found`);
			expect(providerRequests).toBe(0);
		} finally {
			await session?.dispose();
			await fixture.cleanup();
		}
	});

	test("provider-mismatched selector rejects a preloaded dynamic target without mutating the registry", async () => {
		const fixture = await seedOwnedDiscoveryFixture("wrong");
		const admissions: boolean[] = [];
		const sharedRegistry = fixture.preloadedRegistry;
		if (!sharedRegistry) throw new Error("Expected preloaded provider-mismatch registry");
		const discoveryStateBefore = sharedRegistry.getProviderDiscoveryState(fixture.provider);
		let providerRequests = 0;
		let session: { dispose(): Promise<void> } | undefined;
		try {
			using _admissions = spyOnCacheAdmissions(admissions);
			using _blockedFetch = hookFetch(() => {
				providerRequests += 1;
				return Promise.reject(new Error("provider request"));
			});
			const result = await createAgentSession({
				...ownedDiscoverySessionOptions(fixture, fixture.selectedRowId, fixture.modelId),
				credentialSelector: {
					provider: fixture.foreignProvider,
					selector: { kind: "id", value: String(fixture.foreignRowId) },
					raw: `${fixture.foreignProvider}/id:${fixture.foreignRowId}`,
				},
				modelRegistry: sharedRegistry,
			});
			session = result.session;
			expect(admissions).toEqual([]);
			expect(sharedRegistry.find(fixture.provider, fixture.modelId)).toBeDefined();
			expect(sharedRegistry.getProviderDiscoveryState(fixture.provider)).toEqual(discoveryStateBefore);
			expect(result.session.model).toBeUndefined();
			expect(result.modelFallbackMessage).toBe(`Model "${fixture.provider}/${fixture.modelId}" not found`);
			expect(providerRequests).toBe(0);
		} finally {
			await session?.dispose();
			await fixture.cleanup();
		}
	});

	test("rejects an admitted dynamic target after an extension changes its request context", async () => {
		const fixture = await seedOwnedDiscoveryFixture();
		const admissions: boolean[] = [];
		let providerRequests = 0;
		let session: { dispose(): Promise<void> } | undefined;
		try {
			using _admissions = spyOnCacheAdmissions(admissions);
			using _blockedFetch = hookFetch(() => {
				providerRequests += 1;
				return Promise.reject(new Error("provider request"));
			});
			const result = await createAgentSession({
				...ownedDiscoverySessionOptions(fixture, fixture.selectedRowId, fixture.modelId),
				extensions: [
					api => {
						api.registerProvider(fixture.provider, {
							baseUrl: "https://changed-discovery.example.test/v1",
							headers: { "X-Fixture-Tenant": "changed" },
						});
					},
				],
			});
			session = result.session;
			expect(admissions).toEqual([true]);
			expect(result.session.model).toBeUndefined();
			expect(result.modelFallbackMessage).toBe(`Model "${fixture.provider}/${fixture.modelId}" not found`);
			expect(providerRequests).toBe(0);
		} finally {
			await session?.dispose();
			await fixture.cleanup();
		}
	});

	test("keeps case-insensitive bundled model resolution outside dynamic cache validation", async () => {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled Anthropic model");
		const storedKey = ["fixture", "static", "anthropic"].join("-");
		await authStorage.set(model.provider, [{ type: "api_key", key: storedKey }]);
		const row = authStorage.listCredentialInventory(model.provider)[0];
		if (row?.credentialKind !== "api_key") throw new Error("Expected bundled-model API-key row");
		let providerRequests = 0;
		using _blockedFetch = hookFetch(() => {
			providerRequests += 1;
			return Promise.reject(new Error("provider request"));
		});
		const { session } = await createAgentSession({
			modelRegistry,
			modelPattern: `${model.provider.toUpperCase()}/${model.id.toUpperCase()}`,
			credentialSelector: {
				selector: { kind: "id", value: String(row.id) },
				raw: `id:${row.id}`,
			},
			disableExtensionDiscovery: true,
			settings: Settings.isolated(),
		});
		try {
			expect(session.model).toMatchObject({ provider: model.provider, id: model.id });
			expect(providerRequests).toBe(0);
		} finally {
			await session.dispose();
		}
	});

	test("keeps derived OpenRouter static routes outside dynamic cache validation", async () => {
		const baseModel = getBundledModel("openrouter", "z-ai/glm-4.7");
		if (!baseModel) throw new Error("Expected bundled OpenRouter model");
		const routedId = "z-ai/glm-4.7-20251222:nitro";
		const storedKey = ["fixture", "static", "openrouter"].join("-");
		await authStorage.set(baseModel.provider, [{ type: "api_key", key: storedKey }]);
		const row = authStorage.listCredentialInventory(baseModel.provider)[0];
		if (row?.credentialKind !== "api_key") throw new Error("Expected OpenRouter API-key row");
		let providerRequests = 0;
		using _blockedFetch = hookFetch(() => {
			providerRequests += 1;
			return Promise.reject(new Error("provider request"));
		});
		const { session } = await createAgentSession({
			modelRegistry,
			modelPattern: `${baseModel.provider}/${routedId}`,
			credentialSelector: {
				selector: { kind: "id", value: String(row.id) },
				raw: `id:${row.id}`,
			},
			disableExtensionDiscovery: true,
			settings: Settings.isolated(),
		});
		try {
			expect(session.model).toMatchObject({ provider: baseModel.provider, id: routedId });
			expect(providerRequests).toBe(0);
		} finally {
			await session.dispose();
		}
	});

	test("exact stored literal selector outranks provider environment fallback", async () => {
		const authPath = path.join(tempDir, `env-precedence-${Snowflake.next()}.db`);
		const auth = await AuthStorage.create(authPath);
		const originalOpenAiKey = process.env.OPENAI_API_KEY;
		const siblingEnvName = `GJC_SIBLING_ENV_${Snowflake.next()}`;
		const originalSiblingEnv = process.env[siblingEnvName];
		const storedKey = ["fixture", "stored", "selected"].join("-");
		try {
			await auth.set("openai", [
				{ type: "api_key", key: siblingEnvName },
				{ type: "api_key", key: storedKey },
			]);
			const row = auth.listCredentialInventory("openai")[1];
			if (row?.credentialKind !== "api_key") throw new Error("Expected stored API-key fixture row");
			const selector = { kind: "id" as const, value: String(row.id) };
			process.env.OPENAI_API_KEY = ["fixture", "environment", "fallback"].join("-");
			process.env[siblingEnvName] = ["fixture", "sibling", "one"].join("-");

			expect(await auth.getApiKey("openai", undefined, { credentialSelector: selector })).toBe(storedKey);
			const firstEvidence = auth.getStoredLiteralApiKeyEvidenceGeneration("openai", selector);
			expect(firstEvidence).toBeDefined();
			process.env[siblingEnvName] = ["fixture", "sibling", "two"].join("-");
			expect(auth.getStoredLiteralApiKeyEvidenceGeneration("openai", selector)).toBe(firstEvidence);
		} finally {
			if (originalOpenAiKey === undefined) delete process.env.OPENAI_API_KEY;
			else process.env.OPENAI_API_KEY = originalOpenAiKey;
			if (originalSiblingEnv === undefined) delete process.env[siblingEnvName];
			else process.env[siblingEnvName] = originalSiblingEnv;
			auth.close();
		}
	});

	test("does not apply default role thinking override when modelPattern is explicit", async () => {
		const settings = Settings.isolated({ defaultThinkingLevel: "off" });
		settings.setModelRole("default", "runtime-provider/runtime-reasoning-model:high");

		const { session } = await createAgentSession({
			...buildSessionOptions("runtime-provider/runtime-reasoning-model"),
			settings,
		});

		expect(session.model?.provider).toBe("runtime-provider");
		expect(session.model?.id).toBe("runtime-reasoning-model");
		expect(session.thinkingLevel).toBe("off");
		await session.dispose();
	});

	test("uses model defaultLevel when default thinking is not configured", async () => {
		const { session } = await createAgentSession(buildSessionOptions("runtime-provider/runtime-reasoning-model"));

		expect(session.model?.provider).toBe("runtime-provider");
		expect(session.model?.id).toBe("runtime-reasoning-model");
		expect(session.thinkingLevel).toBe(Effort.Low);
		await session.dispose();
	});

	test("uses explicit defaultThinkingLevel over model defaultLevel", async () => {
		const settings = Settings.isolated({ defaultThinkingLevel: Effort.Minimal });

		const { session } = await createAgentSession({
			...buildSessionOptions("runtime-provider/runtime-reasoning-model"),
			settings,
		});

		expect(session.model?.provider).toBe("runtime-provider");
		expect(session.model?.id).toBe("runtime-reasoning-model");
		expect(session.thinkingLevel).toBe(Effort.Minimal);
		await session.dispose();
	});

	test("selects the settings default model without synchronously validating auth", async () => {
		const defaultModel = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!defaultModel) {
			throw new Error("Expected bundled anthropic default model");
		}

		const authStorage = await AuthStorage.create(path.join(tempDir, "testauth.db"));
		authStorage.setRuntimeApiKey(defaultModel.provider, "test-key");
		const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir, "models.yml"));
		const settings = Settings.isolated();
		settings.setModelRole("default", `${defaultModel.provider}/${defaultModel.id}`);

		const getApiKeySpy = vi
			.spyOn(modelRegistry, "getApiKey")
			.mockRejectedValue(new Error("settings default model should not validate auth during startup"));

		try {
			const { session } = await createAgentSession({
				cwd: tempDir,
				agentDir: tempDir,
				authStorage,
				modelRegistry,
				settings,
				sessionManager: SessionManager.inMemory(),
				disableExtensionDiscovery: true,
				skills: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				enableMCP: false,
				enableLsp: false,
				workspaceTree: { rootPath: tempDir, rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
				toolNames: [],
				rules: [],
			});

			try {
				expect(session.model?.provider).toBe(defaultModel.provider);
				expect(session.model?.id).toBe(defaultModel.id);
				expect(getApiKeySpy).not.toHaveBeenCalled();
			} finally {
				await session.dispose();
			}
		} finally {
			getApiKeySpy.mockRestore();
			authStorage.close();
		}
	});

	test("unqualified preferred credential overrides a default model from another provider", async () => {
		// `runtime-provider` is registered with a config apiKey (via `registerRuntimeProvider`
		// in `beforeEach`), which is intentionally incompatible with a preferred-credential
		// selector (`#assertPreferredCredentialSelectorUsable` rejects providers with an active
		// API-key override). The preferred row therefore has to live on a real OAuth-backed
		// provider; a bundled provider with no separate config registration here works.
		const anthropicModel = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!anthropicModel) throw new Error("Expected a bundled anthropic model");
		await authStorage.set("anthropic", [
			{
				type: "oauth",
				access: "token-test-primary",
				refresh: "refresh-test-primary",
				expires: Date.now() + 60 * 60_000,
				email: "primary@example.test",
			},
		]);
		const preferredRow = authStorage.exportSnapshot().credentials.find(entry => entry.provider === "anthropic");
		if (!preferredRow) throw new Error("Expected an anthropic credential row");
		const settings = Settings.isolated();
		// Default points at `runtime-provider`, a different provider than the preference.
		settings.setModelRole("default", "runtime-provider/runtime-model");

		const { session } = await createAgentSession({
			...buildSessionOptions(),
			settings,
			preferredCredentialSelector: {
				selector: { kind: "id", value: String(preferredRow.id) },
				raw: `id:${preferredRow.id}`,
			},
		});
		try {
			// The settings default model role ("runtime-provider/runtime-model") is skipped
			// because its provider mismatches the preference; the resolved model falls back to
			// whichever anthropic candidate the fallback scan finds first — provider correctness
			// is the invariant under test, not a specific catalog entry.
			expect(session.model?.provider).toBe("anthropic");
			expect(authStorage.hasRuntimePreferredCredentialSelector("anthropic")).toBe(true);
			expect(authStorage.hasRuntimePreferredCredentialSelector("runtime-provider")).toBe(false);
		} finally {
			await session.dispose();
		}
	});

	test("honors explicit provider priority when selecting curated startup defaults", async () => {
		const anthropicDefault = getBundledModel("anthropic", DEFAULT_MODEL_PER_PROVIDER.anthropic);
		const bedrockDefault = getBundledModel("amazon-bedrock", DEFAULT_MODEL_PER_PROVIDER["amazon-bedrock"]);
		if (!anthropicDefault || !bedrockDefault) throw new Error("Expected bundled Anthropic and Bedrock defaults");

		authStorage.setRuntimeApiKey("anthropic", "anthropic-test-key");
		authStorage.setRuntimeApiKey("amazon-bedrock", "bedrock-test-key");
		const settings = Settings.isolated({ modelProviderOrder: ["amazon-bedrock", "anthropic"] });
		const { session } = await createAgentSession({
			...buildSessionOptions(),
			settings,
		});

		try {
			expect(session.model).toMatchObject({ provider: bedrockDefault.provider, id: bedrockDefault.id });
			expect(session.model?.id).not.toBe(anthropicDefault.id);
		} finally {
			await session.dispose();
		}
	});

	test(
		"same-provider sibling registry overrides do not block startup or session pin validation",
		async () => {
			const provider = "anthropic";
			const model = getBundledModel(provider, "claude-sonnet-4-5");
			if (!model) throw new Error("Expected bundled Anthropic model");
			const modelId = model.id;
			const sharedAuth = await AuthStorage.create(path.join(tempDir, `shared-selector-${Snowflake.next()}.db`));
			const firstRegistry = new ModelRegistry(
				sharedAuth,
				path.join(tempDir, `shared-selector-a-${Snowflake.next()}.yml`),
				undefined,
				{
					automaticRefresh: false,
				},
			);
			const secondRegistry = new ModelRegistry(
				sharedAuth,
				path.join(tempDir, `shared-selector-b-${Snowflake.next()}.yml`),
				undefined,
				{
					automaticRefresh: false,
				},
			);
			let session:
				| {
						model: Model | undefined;
						setCredentialPin(provider: string, selector: { kind: "id"; value: string }): Promise<void>;
						dispose(): Promise<void>;
				  }
				| undefined;
			try {
				await sharedAuth.set(provider, [
					{
						type: "oauth",
						access: "shared-selector-access",
						refresh: "shared-selector-refresh",
						expires: Date.now() + 60 * 60_000,
						email: "shared-selector@example.test",
					},
				]);
				const row = sharedAuth.listCredentialInventory(provider)[0];
				if (!row) throw new Error("Expected shared selector OAuth row");
				const selector = { kind: "id" as const, value: String(row.id) };
				secondRegistry.registerProvider(provider, {
					baseUrl: "https://shared-selector-b.example.test",
					api: "anthropic-messages",
					apiKey: "shared-selector-second-key",
				});
				expect(await secondRegistry.getApiKeyForProvider(provider)).toBe("shared-selector-second-key");

				// Registry B's same-provider key must not make registry A's OAuth selector
				// appear unusable. This is the direct owner-scoped startup authority check.
				expect(
					await firstRegistry.getApiKeyForProvider(provider, undefined, undefined, {
						credentialSelector: selector,
					}),
				).toBe("shared-selector-access");

				const result = await createAgentSession({
					cwd: tempDir,
					agentDir: tempDir,
					sessionManager: SessionManager.inMemory(tempDir),
					modelRegistry: firstRegistry,
					modelPattern: `${provider}/${modelId}`,
					credentialSelector: { provider, selector, raw: `${provider}/id:${row.id}` },
					settings: Settings.isolated({ "compaction.enabled": false, "todo.enabled": false }),
					disableExtensionDiscovery: true,
					extensions: [],
					skills: [],
					contextFiles: [],
					promptTemplates: [],
					slashCommands: [],
					enableMCP: false,
					enableLsp: false,
					workspaceTree: { rootPath: tempDir, rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
					toolNames: [],
					rules: [],
				});
				session = result.session;
				expect(session.model).toMatchObject({ provider, id: modelId });
				await session.setCredentialPin(provider, selector);

				secondRegistry.dispose();
				expect(
					await firstRegistry.getApiKeyForProvider(provider, undefined, undefined, {
						credentialSelector: selector,
					}),
				).toBe("shared-selector-access");
			} finally {
				await session?.dispose();
				firstRegistry.dispose();
				secondRegistry.dispose();
				sharedAuth.close();
			}
		},
		{ timeout: 60_000 },
	);

	test("uses an unqualified credential selector while checking fallback model availability", async () => {
		const anthropicModel = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!anthropicModel) throw new Error("Expected a bundled anthropic model");
		await authStorage.set("anthropic", [
			{
				type: "oauth",
				access: "selector-access",
				refresh: "selector-refresh",
				expires: Date.now() + 60_000,
				email: "selector@example.test",
			},
		]);
		const row = authStorage.exportSnapshot().credentials.find(entry => entry.provider === "anthropic");
		if (!row) throw new Error("Expected an anthropic credential row");
		const calls: Array<{ provider: string; selector: unknown }> = [];
		const getApiKeySpy = vi.spyOn(modelRegistry, "getApiKey").mockImplementation(async (model, _session, options) => {
			calls.push({ provider: model.provider, selector: options?.credentialSelector });
			return model.provider === "anthropic" && options?.credentialSelector?.kind === "id"
				? "selected-key"
				: undefined;
		});
		try {
			const { session } = await createAgentSession({
				...buildSessionOptions(),
				credentialSelector: {
					selector: { kind: "id", value: String(row.id) },
					raw: `id:${row.id}`,
				},
			});
			try {
				expect(session.model?.provider).toBe("anthropic");
				expect(calls.some(call => call.provider === "anthropic" && call.selector !== undefined)).toBe(true);
			} finally {
				await session.dispose();
			}
		} finally {
			getApiKeySpy.mockRestore();
		}
	});

	test("passes the resolved provider credential scope into the AgentSession", async () => {
		const scopeId = "provider-credential-scope";
		const { session } = await createAgentSession({
			...buildSessionOptions("runtime-provider/runtime-model"),
			providerSessionId: scopeId,
			credentialSessionId: undefined,
		});
		try {
			expect(session.credentialSessionId).toBe(scopeId);
			expect(authStorage.hasCredentialScopeLease(scopeId)).toBe(true);
		} finally {
			await session.dispose();
		}
		expect(authStorage.hasCredentialScopeLease(scopeId)).toBe(false);
	});

	test("a model resolved from another provider than the preferred credential fails closed", async () => {
		await authStorage.set("anthropic", [
			{
				type: "oauth",
				access: "token-test-primary",
				refresh: "refresh-test-primary",
				expires: Date.now() + 60 * 60_000,
				email: "primary@example.test",
			},
		]);
		const preferredRow = authStorage.exportSnapshot().credentials.find(entry => entry.provider === "anthropic");
		if (!preferredRow) throw new Error("Expected an anthropic credential row");

		await expect(
			createAgentSession({
				...buildSessionOptions("runtime-provider/runtime-model"),
				preferredCredentialSelector: {
					selector: { kind: "id", value: String(preferredRow.id) },
					raw: `id:${preferredRow.id}`,
				},
			}),
		).rejects.toThrow(/--prefer-credential id:\d+ matches anthropic, but the resolved model uses runtime-provider/);
	});

	test("persists model substitution metadata on new session model_change", async () => {
		const effectiveModel: Model = {
			id: "gpt-5.5",
			name: "GPT-5.5",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://api.openai.com/v1",
			reasoning: true,
			thinking: { minLevel: Effort.Minimal, maxLevel: Effort.XHigh, mode: "effort" },
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 400000,
			maxTokens: 8192,
		};
		const requestedModel: Model = {
			...effectiveModel,
			id: "gpt-5.3-codex",
			name: "GPT-5.3 Codex",
			contextWindow: 272000,
		};
		const sessionManager = SessionManager.inMemory(tempDir);

		const { session } = await createAgentSession({
			cwd: tempDir,
			agentDir: tempDir,
			model: effectiveModel,
			thinkingLevel: Effort.High,
			modelSubstitution: { requestedModel, reason: "auth_unavailable" },
			sessionManager,
			disableExtensionDiscovery: true,
			skills: [],
			rules: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			workspaceTree: { rootPath: tempDir, rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
			toolNames: [],
			enableMCP: false,
			enableLsp: false,
		});

		try {
			const modelChanges = sessionManager.getEntries().filter(entry => entry.type === "model_change");
			expect(modelChanges).toHaveLength(1);
			expect(modelChanges[0]).toMatchObject({
				type: "model_change",
				model: "openai-codex/gpt-5.5",
				previousModel: "openai-codex/gpt-5.3-codex",
				reason: "auth_unavailable",
				thinkingLevel: Effort.High,
			});
		} finally {
			await session.dispose();
		}
	});

	test("restores the configured default-chain head over legacy models.default on resume", async () => {
		const sessionManager = SessionManager.create(tempDir, path.join(tempDir, "sessions"));
		// Legacy scalar model diverges from the configured chain head.
		sessionManager.appendModelChange("runtime-provider/runtime-reasoning-model", "default");
		sessionManager.appendConfiguredModelChain({
			role: "default",
			entries: ["runtime-provider/runtime-model", "runtime-provider/runtime-reasoning-model"],
			origin: "model_selection",
			explicitHead: true,
		});
		await sessionManager.ensureOnDisk();
		await sessionManager.flush();
		const sessionFile = sessionManager.getSessionFile();
		if (!sessionFile) throw new Error("Expected persisted session file");
		await sessionManager.close();

		authStorage.setRuntimeApiKey("runtime-provider", "test-key");
		const resumedManager = await SessionManager.open(sessionFile, tempDir);
		const { session } = await createAgentSession({
			...buildSessionOptions(""),
			modelPattern: undefined,
			sessionManager: resumedManager,
		});

		try {
			expect(session.model?.provider).toBe("runtime-provider");
			expect(session.model?.id).toBe("runtime-model");
		} finally {
			await session.dispose();
		}
	});
	test("falls back to the global default without seeding an exhausted persisted controller", async () => {
		const sessionManager = SessionManager.create(tempDir, path.join(tempDir, "sessions"));
		sessionManager.appendConfiguredModelChain({
			role: "default",
			entries: ["missing-provider/first", "missing-provider/second"],
			origin: "model_selection",
			explicitHead: true,
		});
		await sessionManager.ensureOnDisk();
		await sessionManager.flush();
		const sessionFile = sessionManager.getSessionFile();
		if (!sessionFile) throw new Error("Expected persisted session file");
		await sessionManager.close();

		authStorage.setRuntimeApiKey("runtime-provider", "test-key");
		const settings = Settings.isolated();
		settings.setModelRole("default", "runtime-provider/runtime-model");
		const resumedManager = await SessionManager.open(sessionFile, tempDir);
		const { session } = await createAgentSession({
			...buildSessionOptions(""),
			modelPattern: undefined,
			settings,
			sessionManager: resumedManager,
		});

		try {
			expect(session.model).toMatchObject({ provider: "runtime-provider", id: "runtime-model" });
			expect(session.getConfiguredModelChain("default")).toEqual([
				"missing-provider/first",
				"missing-provider/second",
			]);
		} finally {
			await session.dispose();
		}
	});
	async function resumeWithSavedChain(entries: string[]): Promise<SessionManager> {
		const sessionManager = SessionManager.create(tempDir, path.join(tempDir, "sessions"));
		sessionManager.appendConfiguredModelChain({
			role: "default",
			entries,
			origin: "model_selection",
			explicitHead: true,
		});
		await sessionManager.ensureOnDisk();
		await sessionManager.flush();
		const sessionFile = sessionManager.getSessionFile();
		if (!sessionFile) throw new Error("Expected persisted session file");
		await sessionManager.close();
		return SessionManager.open(sessionFile, tempDir);
	}

	function registerPaygProvider(): void {
		modelRegistry.registerProvider("payg-provider", {
			baseUrl: "http://127.0.0.1:9/v1",
			apiKey: "PAYG_KEY",
			api: "openai-completions",
			models: [
				{
					id: "payg-model",
					name: "PAYG Model",
					reasoning: false,
					input: ["text"],
					cost: { input: 10, output: 30, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 128000,
					maxTokens: 8192,
				},
			],
		});
		authStorage.setRuntimeApiKey("payg-provider", "test-key");
	}

	test("a removed saved model falls back within its own provider, not to another credentialed provider", async () => {
		// runtime-provider is credentialed and first in automatic order, so the
		// generic fallback would pick it; the saved provider must win instead.
		registerPaygProvider();
		const resumedManager = await resumeWithSavedChain(["payg-provider/removed-preview"]);
		const { session, modelFallbackMessage } = await createAgentSession({
			...buildSessionOptions(""),
			modelPattern: undefined,
			sessionManager: resumedManager,
		});
		try {
			expect(session.model).toMatchObject({ provider: "payg-provider", id: "payg-model" });
			expect(modelFallbackMessage).toBeDefined();
			expect(modelFallbackMessage!).toContain("payg-provider/removed-preview");
		} finally {
			await session.dispose();
		}
	});

	test("a removed saved model never switches to a different provider when its own has nothing callable", async () => {
		const resumedManager = await resumeWithSavedChain(["gone-provider/removed-preview"]);
		const { session, modelFallbackMessage } = await createAgentSession({
			...buildSessionOptions(""),
			modelPattern: undefined,
			sessionManager: resumedManager,
		});
		try {
			expect(session.model).toBeUndefined();
			expect(modelFallbackMessage).toBeDefined();
			expect(modelFallbackMessage!).toContain("gone-provider/removed-preview");
			expect(modelFallbackMessage!).toContain("/model");
			expect(modelFallbackMessage!).not.toContain("runtime-provider");
		} finally {
			await session.dispose();
		}
	});

	test("a fresh session with no saved model still uses the generic credentialed fallback", async () => {
		const { session } = await createAgentSession({ ...buildSessionOptions(""), modelPattern: undefined });
		try {
			expect(session.model?.provider).toBe("runtime-provider");
		} finally {
			await session.dispose();
		}
	});

	test("resumes a bare profile alias through preset-equivalent resolution when a startup profile is configured", async () => {
		// Slash-prefixed catalog id keeps the alias out of the exact canonical-id
		// path, so resolution must pass through the final-segment alias stage.
		modelRegistry.registerProvider("alias-provider", {
			baseUrl: "http://127.0.0.1:9/v1",
			apiKey: "ALIAS_KEY",
			api: "openai-completions",
			models: [
				{
					id: "synthetic/flare-alias",
					name: "Flare Alias",
					reasoning: false,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 128000,
					maxTokens: 8192,
				},
			],
		});
		authStorage.setRuntimeApiKey("alias-provider", "test-key");
		const profileName = modelRegistry.getAvailableModelProfileNames()[0];
		if (!profileName) throw new Error("Expected at least one registered model profile");

		const sessionManager = SessionManager.create(tempDir, path.join(tempDir, "sessions"));
		sessionManager.appendConfiguredModelChain({
			role: "default",
			entries: ["flare-alias"],
			origin: "profile-activation",
			identity: profileName,
			explicitHead: true,
		});
		await sessionManager.ensureOnDisk();
		await sessionManager.flush();
		const sessionFile = sessionManager.getSessionFile();
		if (!sessionFile) throw new Error("Expected persisted session file");
		await sessionManager.close();

		const lookupAliasSpy = vi.spyOn(modelRegistry, "lookupAliasExists");
		const resolveAliasSpy = vi.spyOn(modelRegistry, "resolveModelByLookupAlias");
		const resumedManager = await SessionManager.open(sessionFile, tempDir);
		const { session } = await createAgentSession({
			...buildSessionOptions(""),
			modelPattern: undefined,
			settings: Settings.isolated({ "modelProfile.default": profileName }),
			sessionManager: resumedManager,
			providerSessionId: "provider-affinity",
		});

		try {
			expect(session.model).toMatchObject({ provider: "alias-provider", id: "synthetic/flare-alias" });
			// The persisted bare alias must be resolved through the preset-equivalent
			// alias stage (real registry), not left to exact/fuzzy matching.
			expect(lookupAliasSpy).toHaveBeenCalled();
			expect(resolveAliasSpy).toHaveBeenCalled();
			expect(session.getActiveModelProfile()).toBe(profileName);
			expect(modelRegistry.getSessionCanonicalVariant("provider-affinity")).toBe(
				"alias-provider/synthetic/flare-alias",
			);
			expect(modelRegistry.getSessionCanonicalVariant(resumedManager.getSessionId())).toBeUndefined();
		} finally {
			await session.dispose();
		}
	});

	test("keeps resume exact when no startup profile is configured", async () => {
		modelRegistry.registerProvider("alias-provider", {
			baseUrl: "http://127.0.0.1:9/v1",
			apiKey: "ALIAS_KEY",
			api: "openai-completions",
			models: [
				{
					id: "synthetic/flare-alias",
					name: "Flare Alias",
					reasoning: false,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 128000,
					maxTokens: 8192,
				},
			],
		});
		authStorage.setRuntimeApiKey("alias-provider", "test-key");

		const sessionManager = SessionManager.create(tempDir, path.join(tempDir, "sessions"));
		sessionManager.appendConfiguredModelChain({
			role: "default",
			entries: ["flare-alias"],
			origin: "profile-activation",
			identity: "stale-profile",
			explicitHead: true,
		});
		await sessionManager.ensureOnDisk();
		await sessionManager.flush();
		const sessionFile = sessionManager.getSessionFile();
		if (!sessionFile) throw new Error("Expected persisted session file");
		await sessionManager.close();

		const lookupAliasSpy = vi.spyOn(modelRegistry, "lookupAliasExists");
		const resolveAliasSpy = vi.spyOn(modelRegistry, "resolveModelByLookupAlias");
		const resumedManager = await SessionManager.open(sessionFile, tempDir);
		// Direct/manual startup: no profile default, so the alias stage must not
		// be consulted and the persisted alias falls back to the exact path.
		const { session } = await createAgentSession({
			...buildSessionOptions(""),
			modelPattern: undefined,
			sessionManager: resumedManager,
		});

		try {
			expect(session.model).toMatchObject({ provider: "alias-provider", id: "synthetic/flare-alias" });
			expect(lookupAliasSpy).not.toHaveBeenCalled();
			expect(resolveAliasSpy).not.toHaveBeenCalled();
			expect(session.getActiveModelProfile()).toBeUndefined();
		} finally {
			await session.dispose();
		}
	});

	test("[P2] honors explicit preferred provider during resume fallback when saved model is rejected by preference", async () => {
		// Setup: save payg-provider model, but set preference to anthropic (a bundled provider with OAuth support).
		// This tests that fallback respects the credential preference and selects from the preferred provider.
		registerPaygProvider();
		authStorage.setRuntimeApiKey("payg-provider", "payg-key");

		// Setup: anthropic credentials for the preferred provider
		const anthropicModel = getBundledModel("anthropic", DEFAULT_MODEL_PER_PROVIDER.anthropic);
		if (!anthropicModel) throw new Error("Expected a bundled anthropic model");
		await authStorage.set("anthropic", [
			{
				type: "oauth",
				access: "token-test-preferred",
				refresh: "refresh-test-preferred",
				expires: Date.now() + 60 * 60_000,
				email: "preferred@example.test",
			},
		]);

		// Get the anthropic credential row to create a preference selector
		const anthropicCredential = authStorage
			.exportSnapshot()
			.credentials.find(entry => entry.provider === "anthropic");
		if (!anthropicCredential) throw new Error("Expected an anthropic credential row");

		// This test verifies that when a saved model is rejected due to credential preference,
		// fallback selects a model from the preferred provider, not from the saved provider.
		// Regression test: ensures preferredCredentialSelector is honored during fallback.
		const resumedManager = await resumeWithSavedChain(["payg-provider/payg-model"]);
		const { session } = await createAgentSession({
			...buildSessionOptions("", resumedManager),
			preferredCredentialSelector: {
				selector: { kind: "id", value: String(anthropicCredential.id) },
				raw: `id:${anthropicCredential.id}`,
			},
		});
		try {
			// The saved payg-model should be rejected by the preference (credential mismatch),
			// and fallback should select an anthropic model instead.
			expect(session.model).toBeDefined();
			expect(session.model?.provider).toBe("anthropic");
			expect(authStorage.hasRuntimePreferredCredentialSelector("anthropic")).toBe(true);
			expect(authStorage.hasRuntimePreferredCredentialSelector("payg-provider")).toBe(false);
		} finally {
			await session.dispose();
		}
	});

	test("[P2] matches saved provider identity case-insensitively when filtering fallback candidates", async () => {
		// Setup: simulated case-mismatch scenario
		modelRegistry.registerProvider("openai", {
			baseUrl: "http://127.0.0.1:9/v1",
			apiKey: "OPENAI_KEY",
			api: "openai-completions",
			models: [
				{
					id: "gpt-4-turbo",
					name: "GPT-4 Turbo",
					reasoning: false,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 128000,
					maxTokens: 4096,
				},
				{
					id: "gpt-4-fallback",
					name: "GPT-4 Fallback",
					reasoning: false,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 128000,
					maxTokens: 4096,
				},
			],
		});
		authStorage.setRuntimeApiKey("openai", "openai-key");

		// Create a session manager with saved chain using uppercase provider name (for a removed model)
		const resumedManager = await resumeWithSavedChain(["OPENAI/gpt-4-turbo-removed"]); // removed model with uppercase provider

		const { session, modelFallbackMessage } = await createAgentSession({
			...buildSessionOptions(undefined, resumedManager),
		});
		try {
			// Should match case-insensitively and select an openai model (not undefined)
			// even though the persisted selector uses uppercase OPENAI
			expect(session.model?.provider).toBe("openai");
			expect(session.model).toBeDefined();
			expect(["gpt-4-turbo", "gpt-4-fallback"]).toContain(session.model!.id);
			expect(modelFallbackMessage).toBeDefined();
			expect(modelFallbackMessage!).toContain("OPENAI/gpt-4-turbo-removed");
		} finally {
			await session.dispose();
		}
	});

	test("[P2] fail closed when saved model provider cannot be identified but model is unavailable", async () => {
		// Regression test: when a saved model is unavailable but we can't identify the provider,
		// we should NOT fall through to an arbitrary provider. Must fail closed.
		modelRegistry.registerProvider("payg-provider", {
			baseUrl: "http://127.0.0.1:9/v1",
			apiKey: "PAYG_KEY",
			api: "openai-completions",
			models: [
				{
					id: "payg-model-1",
					name: "PAYG Model 1",
					reasoning: false,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 128000,
					maxTokens: 4096,
				},
			],
		});
		modelRegistry.registerProvider("anthropic", {
			baseUrl: "http://127.0.0.1:9/v1",
			apiKey: "ANTHROPIC_KEY",
			api: "anthropic",
			models: [
				{
					id: "claude-3.5",
					name: "Claude 3.5",
					reasoning: false,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 200000,
					maxTokens: 16384,
				},
			],
		});
		authStorage.setRuntimeApiKey("payg-provider", "payg-key");
		authStorage.setRuntimeApiKey("anthropic", "anthropic-key");

		// Create a session with a saved model chain that uses a provider that no longer exists
		// The saved selector would have been "unknown-provider/removed-model" but provider is gone
		const resumedManager = await resumeWithSavedChain(["unknown-provider/removed-model"]);

		const { session, modelFallbackMessage } = await createAgentSession({
			...buildSessionOptions(undefined, resumedManager),
		});
		try {
			// Critical: session.model should be undefined because we can't identify the saved provider.
			// We should NOT fall back to payg-provider or anthropic (arbitrary providers).
			// This is the fail-closed behavior.
			expect(session.model).toBeUndefined();
			expect(modelFallbackMessage).toBeDefined();
			// Message should indicate that a model needs to be selected
			expect(modelFallbackMessage!).toContain("/model");
		} finally {
			await session.dispose();
		}
	});
});
