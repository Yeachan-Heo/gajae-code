import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Agent, INTENT_FIELD } from "@gajae-code/agent-core";
import {
	closeModelCache,
	DEFAULT_MODEL_PER_PROVIDER,
	Effort,
	getBundledModel,
	type Model,
	readModelCache,
	writeModelCache,
} from "@gajae-code/ai";
import { createMockModel } from "@gajae-code/ai/providers/mock";
import { ConfigFile } from "@gajae-code/coding-agent/config/config-file";
import { withFileLock } from "@gajae-code/coding-agent/config/file-lock";
import * as modelPresetRegistryModule from "@gajae-code/coding-agent/config/model-preset-registry";
import { materializeActiveModelProfileAssignments } from "@gajae-code/coding-agent/config/model-profile-activation";
import type { ModelProfileDefinition } from "@gajae-code/coding-agent/config/model-profiles";
import { ModelRegistry, ModelsConfigFile } from "@gajae-code/coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@gajae-code/coding-agent/config/settings";
import { localBackend } from "@gajae-code/coding-agent/memory-backend/local-backend";
import { type CreateAgentSessionResult, createAgentSession } from "@gajae-code/coding-agent/sdk";
import { AgentSession } from "@gajae-code/coding-agent/session/agent-session";
import { AuthStorage } from "@gajae-code/coding-agent/session/auth-storage";
import { SessionManager } from "@gajae-code/coding-agent/session/session-manager";
import {
	addApiCompatibleProvider,
	commitProviderSetupRename,
	type ProviderSetupRenameCleanup,
	reloadAtCommit,
} from "@gajae-code/coding-agent/setup/provider-onboarding";
import { getAgentDbPath, getAgentDir, hookFetch, logger, Snowflake, setAgentDir } from "@gajae-code/utils";
import { markProviderReloadPending, providerReloadPending } from "../src/config/internal/provider-commit";
import { ModelSettingsLockedError } from "../src/sdk/session";

setDefaultTimeout(20_000);

describe("createAgentSession deferred model pattern resolution", () => {
	let tempDir: string;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let restorePresetRegistryRefresh: (() => void) | undefined;
	let presetPublicationCapture: Array<() => void> | undefined;

	beforeEach(async () => {
		resetSettingsForTest();
		presetPublicationCapture = undefined;
		// Keep the background preset refresh on its 30s startup timer from calling
		// raw.githubusercontent.com while a test is recording or blocking fetches (#8914).
		const presetRefresh = vi
			.spyOn(modelPresetRegistryModule, "refreshModelPresetRegistryInBackground")
			.mockImplementation((_dependencies, onAccepted) => {
				if (onAccepted) presetPublicationCapture?.push(onAccepted);
				return async () => {};
			});
		restorePresetRegistryRefresh = () => presetRefresh.mockRestore();
		tempDir = path.join(os.tmpdir(), `pi-sdk-model-selection-${Snowflake.next()}`);
		fs.mkdirSync(tempDir, { recursive: true });
		authStorage = await AuthStorage.create(path.join(tempDir, "testauth.db"));
		// Provider discovery probes must not intercept the independent preset manifest download.
		modelRegistry = new ModelRegistry(authStorage, path.join(tempDir, "models.yml"), undefined, {
			automaticRefresh: false,
		});
		registerRuntimeProvider(modelRegistry);
	});

	afterEach(async () => {
		resetSettingsForTest();
		await modelRegistry?.dispose();
		authStorage?.close();
		restorePresetRegistryRefresh?.();
		restorePresetRegistryRefresh = undefined;
		presetPublicationCapture = undefined;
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

	const ownedOrigin = "https://owned-discovery.example.test";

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
		const baseUrl = `${ownedOrigin}/v1`;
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
							baseUrl: ownedOrigin,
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
				{ type: "api_key", key: wrongKey, origin: ownedOrigin },
				{ type: "api_key", key: selectedKey, origin: ownedOrigin },
				{ type: "api_key", key: commandReference, origin: ownedOrigin },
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
				expect(await seedAuth.getApiKey(provider, undefined, { baseUrl })).toBe(wrongKey);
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

	test("does not schedule the real background preset refresh timer", async () => {
		const timerSpy = vi.spyOn(globalThis, "setTimeout");
		const timerRegistry = new ModelRegistry(authStorage, path.join(tempDir, "preset-timer-models.yml"), undefined, {
			agentDir: tempDir,
		});
		try {
			expect(
				timerSpy.mock.calls.some(
					call => call[1] === modelPresetRegistryModule.MODEL_PRESET_REGISTRY_STARTUP_DELAY_MS,
				),
			).toBe(false);
		} finally {
			await timerRegistry.dispose();
			timerSpy.mockRestore();
		}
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

	test.each([
		false,
		true,
	])("an unresolved restart marker rejects a saved dynamic model without current credential evidence (rollback=%s)", async rollback => {
		const fixture = await seedOwnedDiscoveryFixture("wrong");
		const registry = fixture.preloadedRegistry;
		if (!registry) throw new Error("Expected preloaded foreign-credential registry");
		const { provider, modelId } = fixture;
		const modelsPath = path.join(fixture.agentDir, "models.yml");
		markProviderReloadPending(modelsPath).settled();
		const discoveryStateBefore = registry.getProviderDiscoveryState(provider);
		let providerRequests = 0;
		using _blockedFetch = hookFetch(() => {
			providerRequests += 1;
			return Promise.reject(new Error("provider request"));
		});
		let outcome: CreateAgentSessionResult | Error | undefined;
		try {
			if (rollback) {
				using _fail = vi
					.spyOn(registry.authStorage, "set")
					.mockRejectedValueOnce(new Error("fixture credential failure"));
				let replacement: ProviderSetupRenameCleanup | undefined;
				try {
					await expect(
						addApiCompatibleProvider({
							providerId: provider,
							compatibility: "openai",
							baseUrl: ownedOrigin,
							apiKey: "fixture-rollback",
							models: ["replacement"],
							modelsPath,
							force: true,
							authStorage: registry.authStorage,
							commit: (rename, stagedFile) => {
								replacement = commitProviderSetupRename(rename, stagedFile!);
							},
							onConfigRolledBack: () => replacement?.rollback(),
						}),
					).rejects.toThrow("previous provider settings were restored");
				} finally {
					replacement?.settled();
				}
			}
			expect(providerReloadPending(modelsPath)).toBe(true);
			expect(registry.find(provider, modelId)).toBeDefined();
			outcome = await createAgentSession({
				...buildSessionOptions(undefined, savedModelSession(`${provider}/${modelId}`)),
				...ownedDiscoverySessionOptions(fixture, fixture.selectedRowId),
				modelPattern: undefined,
				modelRegistry: registry,
				settings: Settings.isolated(),
			}).catch((error: unknown) => {
				if (!(error instanceof Error)) throw error;
				return error;
			});
			expect(outcome).toBeInstanceOf(Error);
			expect((outcome as Error).message).toContain(
				`Model ${provider}/${modelId} is no longer available after its provider configuration changed`,
			);
			expect(providerRequests).toBe(0);
			expect(registry.find(provider, modelId)).toBeDefined();
			expect(registry.getProviderDiscoveryState(provider)).toEqual(discoveryStateBefore);
			expect(providerReloadPending(modelsPath)).toBe(true);
		} finally {
			if (outcome && !(outcome instanceof Error)) await outcome.session.dispose();
			await fixture.cleanup();
		}
	});

	test("profile writes during saved-model discovery keep a live-only fallback through late recovery", async () => {
		const fixture = await seedOwnedDiscoveryFixture("wrong");
		const registry = fixture.preloadedRegistry!;
		const { provider, modelId } = fixture;
		try {
			// A sensitive discovery header gives discovered rows one-off provenance, so no disk row is reused.
			await Bun.write(
				path.join(fixture.agentDir, "models.yml"),
				JSON.stringify({
					providers: {
						[provider]: {
							baseUrl: "https://owned-discovery.example.test",
							api: "openai-responses",
							headers: { "CF-Access-Jwt-Assertion": "fixture-access-token" },
							discovery: { type: "openai-models-list" },
						},
					},
				}),
			);
			await registry.refreshStatic();
			let requests = 0;
			using _fetch = hookFetch(async () => {
				requests += 1;
				// Every discovery request races a profile write.
				await registry.saveCustomModelProfile(`during-discovery-${requests}`, {
					display_name: "During discovery",
					required_providers: [provider],
					model_mapping: { default: `${provider}/selected-only` },
				});
				return Response.json({ data: [{ id: "selected-only" }] });
			});
			const { session } = await createAgentSession({
				...buildSessionOptions(undefined, savedModelSession(`${provider}/${modelId}`)),
				...ownedDiscoverySessionOptions(fixture, fixture.selectedRowId),
				modelPattern: undefined,
				modelRegistry: registry,
				settings: Settings.isolated(),
				refreshSavedModelProviders: true,
			});
			try {
				expect(registry.getModelProfile("during-discovery-1")?.displayName).toBe("During discovery");
				// No profile write rebuilt the catalog, so the live-only row survives both releases.
				expect(session.model?.id).toBe("selected-only");
				// Prompt-time chain resolution reads the live catalog, so the row must stay published.
				expect(registry.find(provider, "selected-only", session.credentialSessionId)?.id).toBe("selected-only");
				expect(requests).toBe(1);
			} finally {
				await session.dispose();
			}
		} finally {
			await fixture.cleanup();
		}
	});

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
			using debug = vi.spyOn(logger, "debug").mockImplementation(() => {});
			using failure = vi
				.spyOn(registry, "getApiKeyForProvider")
				.mockRejectedValueOnce(new Error("credential unavailable: sensitive-selector@example.test"));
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
				expect(JSON.stringify(debug.mock.calls)).not.toContain("sensitive-selector@example.test");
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
				{
					type: "oauth",
					access: "fixture-access",
					refresh: "fixture-refresh",
					expires: Date.now() + 3600000,
					origin: ownedOrigin,
				},
			]);
			auth.setSessionCredentialAuto(provider, scope);
			expect(await auth.getApiKey(provider, scope, { baseUrl: ownedOrigin })).toBe("fixture-access");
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
				if (envSourced)
					expect(await auth.peekApiKey(provider, { baseUrl: ownedOrigin })).toBe("fixture-literal-wrong");
				auth.setRuntimeCredentialSelector(provider, { kind: "id", value: String(fixture.selectedRowId) });
				const manager = savedModelSession(`${provider}/${modelId}`);
				// Use a stable scope: AUTO ranks stored rows by scope, not by insertion order.
				const credentialSessionId = "auto-scope";
				await auth.getApiKey(provider, credentialSessionId, {
					baseUrl: ownedOrigin,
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

	test("an interrupted marker accepts a scope-proven cached listing when offline", async () => {
		const fixture = await seedOwnedDiscoveryFixture();
		let session: AgentSession | undefined;
		try {
			const modelsPath = path.join(fixture.agentDir, "models.yml");
			const staged = path.join(fixture.agentDir, "staged.yml");
			fs.copyFileSync(modelsPath, staged);
			markProviderReloadPending(staged).settled();
			fs.renameSync(staged, modelsPath);
			using _offline = hookFetch(() => Promise.reject(new Error("offline")));
			const result = await createAgentSession({
				...buildSessionOptions(undefined, savedModelSession(`${fixture.provider}/${fixture.modelId}`)),
				...ownedDiscoverySessionOptions(fixture, fixture.selectedRowId),
				modelPattern: undefined,
				modelRegistry: undefined,
				settings: Settings.isolated(),
				refreshSavedModelProviders: true,
			});
			session = result.session;
			expect(session.model?.id).toBe(fixture.modelId);
		} finally {
			await session?.dispose();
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

	// Captures the real preset-publication callback each registry hands to the stubbed background refresher.
	function capturePresetPublications(accepted: Array<() => void>) {
		presetPublicationCapture = accepted;
		return {
			[Symbol.dispose]() {
				if (presetPublicationCapture === accepted) presetPublicationCapture = undefined;
			},
		};
	}

	test("preset publication and scoped settings cannot expose a renamed endpoint to an active dispatch", async () => {
		const accepted: Array<() => void> = [];
		using _presets = capturePresetPublications(accepted);
		const file = path.join(tempDir, "lease-models.yml");
		const write = (baseUrl: string) =>
			Bun.write(
				file,
				JSON.stringify({
					providers: {
						gateway: { api: "openai-completions", apiKey: "fixture-key", baseUrl, models: [{ id: "stable" }] },
					},
				}),
			);
		const previous = "https://gateway.example.test/v1";
		const next = "https://gateway.example.test/replaced/v1";
		await write(previous);
		const registry = new ModelRegistry(authStorage, file);
		const endpoint = () => registry.find("gateway", "stable")?.baseUrl;
		try {
			expect(endpoint()).toBe(previous);
			const release = registry.reserveModelDispatch();
			if (!release) throw new Error("Expected an active dispatch");
			const unlock = await registry.acquirePublicationFence();
			const written = Promise.withResolvers<void>();
			let reload: Promise<void> | undefined;
			try {
				accepted[0]!();
				reload = registry.refresh("offline", "dispatch", written.promise);
				await write(next);
				written.resolve();
				unlock();
				// Let the earlier preset publication run while the dispatch still owns the old catalog.
				await Bun.sleep(0);
				expect(endpoint()).toBe(previous);
				registry.setScopedSettings(Settings.isolated());
				expect(endpoint()).toBe(previous);
			} finally {
				written.resolve();
				unlock();
				release();
				await reload;
			}
			expect(endpoint()).toBe(next);
		} finally {
			await registry.dispose();
		}
	});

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

	test("profile writes during saved-model selection publish profiles without republishing cleaned rows", async () => {
		const fixture = await seedOwnedDiscoveryFixture("wrong");
		const scope = "selected";
		const registry = fixture.preloadedRegistry!;
		const profile = {
			display_name: "Fixture profile",
			required_providers: [fixture.provider],
			model_mapping: { default: `${fixture.provider}/${fixture.modelId}` },
		};
		try {
			expect(registry.find(fixture.provider, fixture.modelId)).toBeDefined();
			registry.authStorage.setSessionCredentialSelector(scope, fixture.provider, {
				kind: "id",
				value: String(fixture.selectedRowId),
			});
			const release = await registry.reserveSavedModelRestore(scope);
			try {
				await registry.invalidateUnscopedSavedModels(fixture.provider, scope);
				expect(registry.find(fixture.provider, fixture.modelId)).toBeUndefined();
				await registry.saveCustomModelProfile("first", profile);
				expect(registry.getModelProfile("first")?.displayName).toBe("Fixture profile");
				await registry.renameCustomModelProfile("first", "Renamed profile");
				expect(registry.getModelProfile("first")?.displayName).toBe("Renamed profile");
				// The other account's cached row stays out until the restore releases.
				expect(registry.find(fixture.provider, fixture.modelId)).toBeUndefined();
				using _fetch = hookFetch(() => Response.json({ data: [{ id: "selected-only" }] }));
				await registry.refreshProvider(fixture.provider, "online", scope);
				expect(registry.find(fixture.provider, "selected-only")?.id).toBe("selected-only");
			} finally {
				release();
			}
			// Release does not rebuild the catalog; the next reload picks up the writes.
			expect(registry.find(fixture.provider, "selected-only")?.id).toBe("selected-only");
			expect(registry.getModelProfile("first")?.displayName).toBe("Renamed profile");
			await registry.refreshStatic();
			expect(registry.getModelProfile("first")?.displayName).toBe("Renamed profile");
			await registry.saveCustomModelProfile("second", profile);
			expect(registry.getModelProfile("second")?.displayName).toBe("Fixture profile");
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
			await sharedRegistry.dispose();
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
			await modelRegistry.dispose();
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

	test.each([
		"",
		undefined,
	])("honors explicit preferred provider during resume fallback (modelPattern=%s)", async modelPattern => {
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
			...buildSessionOptions(modelPattern, resumedManager),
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

	describe("saved-model restore and provider-setup commits", () => {
		const commitScope = "commit-scope";
		const commitModel = "commit-model";
		const OLD = "old.commit.example.test";
		const NEW = "new.commit.example.test";

		let mtimeSeconds = Math.floor(Date.now() / 1000);
		// `pin`: AUTO-pin each provider in the commit scope; `keyless`: `auth: none`, no stored key.
		let fixtureAuth = { pin: true, keyless: false };

		function writeProviders(hosts: Record<string, string>, sameMtime = false, api = "openai-responses"): void {
			const providers = Object.fromEntries(
				Object.entries(hosts).map(([provider, host]) => [
					provider,
					{
						baseUrl: `https://${host}`,
						api,
						discovery: { type: "openai-models-list" },
						...(fixtureAuth.keyless ? { auth: "none" } : {}),
					},
				]),
			);
			const modelsPath = path.join(tempDir, "models.yml");
			fs.writeFileSync(modelsPath, JSON.stringify({ providers }));
			// A distinct mtime unless `sameMtime`, so an ordinary reload rereads the file however fast it was replaced.
			if (!sameMtime) mtimeSeconds += 10;
			fs.utimesSync(modelsPath, mtimeSeconds, mtimeSeconds);
		}

		async function seedProviders(
			hosts: Record<string, string>,
			auth: { pin: boolean; keyless: boolean } = { pin: true, keyless: false },
			committedHosts: Record<string, string> = {},
		): Promise<void> {
			fixtureAuth = auth;
			writeProviders(hosts);
			for (const [provider, host] of Object.entries(hosts)) {
				if (!auth.keyless) {
					// Approve the initial and committed endpoints separately before the reload race starts.
					const endpoints = host === OLD ? [OLD, committedHosts[provider] ?? NEW] : [host];
					await authStorage.set(
						provider,
						endpoints.map(endpoint => ({ type: "api_key", key: "fixture-key", origin: `https://${endpoint}` })),
					);
				}
				if (auth.pin) authStorage.setSessionCredentialAuto(provider, commitScope);
			}
			await modelRegistry.refresh("offline");
		}

		/** A resumed transcript whose default chain is `entries`, each provider pinned to AUTO in the commit scope. */
		function commitSession(...entries: string[]): SessionManager {
			const manager = SessionManager.inMemory(tempDir);
			manager.appendModelChange(entries[0]!, "default");
			if (entries.length > 1)
				manager.appendConfiguredModelChain({
					role: "default",
					entries,
					origin: "model_selection",
					explicitHead: true,
				});
			if (fixtureAuth.pin)
				for (const provider of new Set(entries.map(entry => entry.slice(0, entry.indexOf("/")))))
					manager.appendCustomEntry("auth-credential-pin", {
						v: 1,
						provider,
						scopeId: commitScope,
						pin: { auto: true },
					});
			return manager;
		}

		/** A provider-setup commit: the reload takes its queue slot, then models.yml is replaced and the write completes. */
		function queueCommit(hosts: Record<string, string>, sameMtime = false, api = "openai-responses"): Promise<void> {
			const written = Promise.withResolvers<void>();
			const reload = modelRegistry.refresh("offline", commitScope, written.promise);
			writeProviders(hosts, sameMtime, api);
			written.resolve();
			return reload;
		}

		/** Records each catalog request's host; `afterHold` counts those sent once `held` is set. */
		function recordHosts(ids: (host: string) => string[] = () => [commitModel]) {
			const state = { held: false, seen: [] as string[], afterHold: [] as string[] };
			const hook = hookFetch(input => {
				const host = new URL(input instanceof Request ? input.url : String(input)).hostname;
				state.seen.push(host);
				if (state.held) state.afterHold.push(host);
				return Response.json({ data: ids(host).map(id => ({ id })) });
			});
			return Object.assign(state, { [Symbol.dispose]: () => hook[Symbol.dispose]() });
		}

		function commitSessionOptions(sessionManager: SessionManager, settings = Settings.isolated()) {
			return {
				...buildSessionOptions(undefined, sessionManager),
				credentialSessionId: commitScope,
				settings,
				refreshSavedModelProviders: true,
			};
		}

		function sharedRegistrySessionOptions(sessionManager: SessionManager, settings = Settings.isolated()) {
			return {
				...buildSessionOptions(undefined, sessionManager),
				credentialSessionId: commitScope,
				settings,
			};
		}

		/** A resumed transcript pinned to a credential that no longer exists for its provider. */
		function unavailablePinSession(selector: string): SessionManager {
			const manager = SessionManager.inMemory(tempDir);
			manager.appendModelChange(selector, "default");
			manager.appendCustomEntry("auth-credential-pin", {
				v: 1,
				provider: selector.slice(0, selector.indexOf("/")),
				scopeId: commitScope,
				pin: { kind: "email", value: "removed@example.com" },
			});
			return manager;
		}

		/** Starts a session whose startup must fail; returns the error. */
		async function startupError(options: Parameters<typeof createAgentSession>[0]): Promise<Error> {
			const outcome = await createAgentSession(options).catch((error: unknown) => error);
			if (outcome instanceof Error) return outcome;
			await (outcome as Awaited<ReturnType<typeof createAgentSession>>).session.dispose();
			throw new Error("Expected startup to fail closed");
		}

		const materializationTargets: AgentSession[] = [];

		async function createInterruptedMaterializationTarget(input: {
			settings: Settings;
			oldModel: Model;
			oldChain: string[];
			newChain: string[];
		}): Promise<{ file: string }> {
			const target = new AgentSession({
				agent: new Agent({
					getApiKey: () => "fixture-key",
					initialState: { model: input.oldModel, systemPrompt: ["Test"], tools: [], messages: [] },
				}),
				sessionManager: SessionManager.create(tempDir, tempDir),
				settings: input.settings,
				modelRegistry,
			});
			materializationTargets.push(target);
			await target.setModel(input.oldModel, "default", { cause: "restore" });
			target.agent.appendMessage({ role: "user", content: "saved resume message", timestamp: Date.now() });
			target.setConfiguredModelChain("default", input.oldChain, "modelRoles");
			const file = target.sessionFile;
			if (!file) throw new Error("Expected persisted target session");
			await target.sessionManager.ensureOnDisk();
			await target.sessionManager.flush();

			const previousChain = target.getConfiguredModelChainState("default");
			if (!previousChain) throw new Error("Expected persisted configured default chain");
			const nextDefault = [...input.newChain];
			const profileName = "resume-materialization-profile";
			input.settings.override("modelRoles", { default: nextDefault });
			const crashSession = {
				sessionId: target.sessionManager.getSessionId(),
				sessionManager: target.sessionManager,
				model: input.oldModel,
				thinkingLevel: target.thinkingLevel,
				modelRegistry,
				getMaterializableModelProfile: () => profileName,
				getActiveModelProfile: () => profileName,
				getConfiguredModelChain: () => previousChain.entries,
				getConfiguredModelChainState: () => previousChain,
				setConfiguredModelChain: () => {
					throw new Error("simulated crash after durable settings commit");
				},
				dispose: async () => {},
			};
			await expect(
				materializeActiveModelProfileAssignments({
					session: crashSession,
					settings: input.settings,
					assignments: new Map([["default", nextDefault]]),
				}),
			).rejects.toMatchObject({ code: "model_profile_apply_committed" });
			input.settings.clearOverride("modelRoles");
			input.settings.clearOverride("task.agentModelOverrides");
			return { file };
		}

		afterEach(async () => {
			while (materializationTargets.length > 0) await materializationTargets.pop()?.dispose();
			closeModelCache(path.join(tempDir, "models.db"));
		});

		test("a commit queued after cleanup restarts discovery on the committed endpoint", async () => {
			await seedProviders({ "fixture-commit": OLD });
			using hosts = recordHosts();
			const invalidate = modelRegistry.invalidateUnscopedSavedModels.bind(modelRegistry);
			let commit: Promise<void> | undefined;
			using _cleanup = vi
				.spyOn(modelRegistry, "invalidateUnscopedSavedModels")
				.mockImplementation(async (provider, scope) => {
					const removed = await invalidate(provider, scope);
					if (!commit) {
						commit = queueCommit({ "fixture-commit": NEW });
						hosts.held = true;
					}
					return removed;
				});
			const { session } = await createAgentSession(
				commitSessionOptions(commitSession(`fixture-commit/${commitModel}`)),
			);
			try {
				await commit;
				expect(hosts.afterHold).not.toContain(OLD);
				expect(hosts.afterHold).toContain(NEW);
				expect(session.model?.id).toBe(commitModel);
				expect(session.model?.baseUrl).toContain(NEW);
			} finally {
				await session.dispose();
			}
		});

		test("a commit reload rereads a models.yml replaced within the same mtime", async () => {
			await seedProviders({ "fixture-commit": OLD });
			using hosts = recordHosts();
			// An ordinary reload keeps the static mtime shortcut.
			writeProviders({ "fixture-commit": NEW }, true);
			await modelRegistry.refresh("offline");
			await modelRegistry.refreshProvider("fixture-commit", "online", commitScope);
			expect(hosts.seen).toEqual([OLD]);
			await queueCommit({ "fixture-commit": NEW }, true);
			await modelRegistry.refreshProvider("fixture-commit", "online", commitScope);
			expect(hosts.seen).toEqual([OLD, NEW]);
			expect(modelRegistry.find("fixture-commit", commitModel)?.baseUrl).toContain(NEW);
		});

		for (const auth of [
			{ pin: true, keyless: false },
			{ pin: false, keyless: false },
			{ pin: false, keyless: true },
		])
			test(`a restore admitted before a commit yields to it instead of deadlocking (${auth.pin ? "pinned" : auth.keyless ? "keyless" : "unpinned"})`, async () => {
				await seedProviders({ "fixture-commit-a": OLD, "fixture-commit-b": OLD }, auth);
				const entered = Promise.withResolvers<void>();
				const gate = Promise.withResolvers<void>();
				const seen: string[] = [];
				using _fetch = hookFetch(async input => {
					const url = new URL(input instanceof Request ? input.url : String(input));
					seen.push(url.hostname);
					if (seen.length === 1) {
						entered.resolve();
						await gate.promise;
					}
					// Without a pin, the new host drops the id the interrupted OLD fetch cached.
					return Response.json({ data: [{ id: auth.pin || url.hostname === OLD ? commitModel : "other-model" }] });
				});
				const pending = createAgentSession(
					commitSessionOptions(
						commitSession(`fixture-commit-a/${commitModel}`, `fixture-commit-b/${commitModel}`),
					),
				);
				// The first selector's refresh was admitted before the commit; the second is still pending.
				await entered.promise;
				const commit = queueCommit({ "fixture-commit-a": NEW, "fixture-commit-b": NEW });
				const afterHold = seen.length;
				gate.resolve();
				if (!auth.pin) {
					const outcome = await pending.then(
						async ({ session }) => {
							await session.dispose();
							return new Error(`selected ${session.model?.provider}/${session.model?.id}`);
						},
						(error: unknown) => error,
					);
					await commit;
					expect(seen[0]).toBe(OLD);
					expect(seen.slice(afterHold)).not.toContain(OLD);
					expect((outcome as Error).message).toContain(
						`Model fixture-commit-a/${commitModel} is no longer available`,
					);
					return;
				}
				const { session } = await pending;
				try {
					await commit;
					expect(seen[0]).toBe(OLD);
					expect(seen.slice(afterHold)).not.toContain(OLD);
					expect(session.model?.provider).toBe("fixture-commit-a");
					expect(session.model?.baseUrl).toContain(NEW);
				} finally {
					await session.dispose();
				}
			});

		for (const listed of [true, false])
			test(`a commit after early selection ${listed ? "rebinds the model" : "fails startup when the endpoint drops it"}`, async () => {
				await seedProviders({ "fixture-commit": OLD });
				using hosts = recordHosts(host => (host === NEW && !listed ? ["other-model"] : [commitModel]));
				let commit: Promise<void> | undefined;
				const options = {
					...commitSessionOptions(commitSession(`fixture-commit/${commitModel}`)),
					// Extension loading runs after early selection, outside the reservation.
					extensions: [
						() => {
							commit = queueCommit({ "fixture-commit": NEW });
							hosts.held = true;
						},
					],
				};
				if (!listed) {
					expect((await startupError(options)).message).toContain(
						`Model fixture-commit/${commitModel} is no longer available`,
					);
					expect(commit).toBeDefined();
					await commit;
					expect(hosts.afterHold).not.toContain(OLD);
					return;
				}
				const { session } = await createAgentSession(options);
				try {
					expect(commit).toBeDefined();
					expect(hosts.seen[0]).toBe(OLD);
					expect(hosts.afterHold).not.toContain(OLD);
					expect(session.model?.id).toBe(commitModel);
					expect(session.model?.baseUrl).toContain(NEW);
				} finally {
					await session.dispose();
				}
			});

		test("a commit reload that fails during a restore never builds a stale session", async () => {
			await seedProviders({ "fixture-commit": OLD });
			using hosts = recordHosts();
			using reloads = vi.spyOn(ConfigFile.prototype, "getMtimeMs");
			const invalidate = modelRegistry.invalidateUnscopedSavedModels.bind(modelRegistry);
			let commit: Promise<void> | undefined;
			using _cleanup = vi
				.spyOn(modelRegistry, "invalidateUnscopedSavedModels")
				.mockImplementation(async (provider, scope) => {
					const removed = await invalidate(provider, scope);
					if (!commit) {
						commit = queueCommit({ "fixture-commit": NEW });
						commit.catch(() => undefined);
						hosts.held = true;
						// The commit's static reload is the next models.yml stat.
						reloads.mockImplementationOnce(() => {
							throw new Error("fixture reload failure");
						});
					}
					return removed;
				});
			const error = await startupError(commitSessionOptions(commitSession(`fixture-commit/${commitModel}`)));
			expect(error.message).toContain("could not be reloaded");
			expect(error.message).not.toContain(tempDir);
			expect(hosts.afterHold).toEqual([]);
			// A later successful commit supersedes the failure.
			await queueCommit({ "fixture-commit": NEW });
			const { session } = await createAgentSession(
				commitSessionOptions(commitSession(`fixture-commit/${commitModel}`)),
			);
			try {
				expect(session.model?.baseUrl).toContain(NEW);
			} finally {
				await session.dispose();
			}
		});

		test("a commit that writes an unparsable models.yml fails startup until a reload succeeds", async () => {
			await seedProviders({ "fixture-commit": OLD });
			using hosts = recordHosts();
			const modelsPath = path.join(tempDir, "models.yml");
			const invalidate = modelRegistry.invalidateUnscopedSavedModels.bind(modelRegistry);
			let commit: Promise<void> | undefined;
			using _cleanup = vi
				.spyOn(modelRegistry, "invalidateUnscopedSavedModels")
				.mockImplementation(async (provider, scope) => {
					const removed = await invalidate(provider, scope);
					if (!commit) {
						const written = Promise.withResolvers<void>();
						commit = modelRegistry.refresh("offline", commitScope, written.promise);
						fs.writeFileSync(modelsPath, "providers: [unclosed");
						mtimeSeconds += 10;
						fs.utimesSync(modelsPath, mtimeSeconds, mtimeSeconds);
						written.resolve();
						hosts.held = true;
					}
					return removed;
				});
			const options = commitSessionOptions(commitSession(`fixture-commit/${commitModel}`));
			const error = await startupError(options);
			await commit;
			expect(modelRegistry.getError()).toBeDefined();
			expect(error.message).toContain("could not be reloaded");
			expect(error.message).not.toContain(tempDir);
			expect(hosts.afterHold).toEqual([]);
			// A full reload that hits the same config error does not clear the failure.
			await modelRegistry.refresh("offline");
			expect((await startupError(options)).message).toContain("could not be reloaded");
			writeProviders({ "fixture-commit": NEW });
			await modelRegistry.refresh("offline");
			const { session } = await createAgentSession(options);
			try {
				expect(session.model?.baseUrl).toContain(NEW);
			} finally {
				await session.dispose();
			}
		});

		test("a corrupt preset registry does not fail a commit whose models.yml loads", async () => {
			await seedProviders({ "fixture-commit": OLD });
			using _hosts = recordHosts();
			const presets = path.join(tempDir, "model-presets");
			fs.mkdirSync(presets, { recursive: true });
			fs.writeFileSync(path.join(presets, "state.json"), "garbage-primary");
			fs.writeFileSync(path.join(presets, "state.backup.json"), "garbage-backup");
			const commit = queueCommit({ "fixture-commit": NEW });
			await commit;
			expect(modelRegistry.getError()?.id).toBe("model-preset-registry");
			const { session } = await createAgentSession(
				commitSessionOptions(commitSession(`fixture-commit/${commitModel}`)),
			);
			try {
				expect(session.model?.baseUrl).toContain(NEW);
			} finally {
				await session.dispose();
			}
		});

		for (const auth of [
			{ pin: false, keyless: false },
			{ pin: false, keyless: true },
		])
			test(`a commit pending at acquisition does not select its cached stale id (${auth.keyless ? "keyless" : "unpinned"})`, async () => {
				await seedProviders({ "fixture-commit": OLD }, auth);
				using hosts = recordHosts(host => (host === NEW ? ["other-model"] : [commitModel]));
				// OLD's listing is cached; the commit's offline reload republishes it on NEW.
				await modelRegistry.refreshProvider("fixture-commit", "online", commitScope);
				const written = Promise.withResolvers<void>();
				const commit = modelRegistry.refresh("offline", commitScope, written.promise);
				const reserve = modelRegistry.reserveSavedModelRestore.bind(modelRegistry);
				using _reserve = vi.spyOn(modelRegistry, "reserveSavedModelRestore").mockImplementation(scope => {
					const reservation = reserve(scope);
					if (!hosts.held) {
						writeProviders({ "fixture-commit": NEW });
						written.resolve();
						hosts.held = true;
					}
					return reservation;
				});
				const error = await startupError(commitSessionOptions(commitSession(`fixture-commit/${commitModel}`)));
				await commit;
				expect(error.message).toContain(`Model fixture-commit/${commitModel} is no longer available`);
				expect(hosts.seen[0]).toBe(OLD);
				expect(hosts.afterHold).toEqual([NEW]);
			});

		for (const auth of [
			{ pin: false, keyless: false },
			{ pin: false, keyless: true },
		])
			test(`a commit pending at acquisition keeps a valid saved-chain successor (${auth.keyless ? "keyless" : "unpinned"})`, async () => {
				const DROPPED = "dropped.commit.example.test";
				const KEPT = "kept.commit.example.test";
				const committed = { "fixture-commit-a": DROPPED, "fixture-commit-b": KEPT };
				await seedProviders({ "fixture-commit-a": OLD, "fixture-commit-b": OLD }, auth, committed);
				using hosts = recordHosts(host => (host === DROPPED ? ["other-model"] : [commitModel]));
				const written = Promise.withResolvers<void>();
				const commit = modelRegistry.refresh("offline", commitScope, written.promise);
				const reserve = modelRegistry.reserveSavedModelRestore.bind(modelRegistry);
				using _reserve = vi.spyOn(modelRegistry, "reserveSavedModelRestore").mockImplementation(scope => {
					const reservation = reserve(scope);
					if (!hosts.held) {
						writeProviders(committed);
						written.resolve();
						hosts.held = true;
					}
					return reservation;
				});
				const { session } = await createAgentSession(
					commitSessionOptions(
						commitSession(`fixture-commit-a/${commitModel}`, `fixture-commit-b/${commitModel}`),
					),
				);
				try {
					await commit;
					expect(hosts.afterHold).not.toContain(OLD);
					expect(hosts.afterHold).toContain(DROPPED);
					expect(hosts.afterHold).toContain(KEPT);
					expect(session.model?.provider).toBe("fixture-commit-b");
					expect(session.model?.id).toBe(commitModel);
					expect(session.model?.baseUrl).toContain(KEPT);
				} finally {
					await session.dispose();
				}
			});

		test("a shared registry keeps a verified successor after provider removal without mutating itself", async () => {
			const KEPT = "kept.commit.example.test";
			await seedProviders({ "fixture-commit-a": OLD, "fixture-commit-b": KEPT });
			using hosts = recordHosts();
			await modelRegistry.refreshProvider("fixture-commit-a", "online", commitScope);
			await modelRegistry.refreshProvider("fixture-commit-b", "online", commitScope);
			using invalidate = vi.spyOn(modelRegistry, "invalidateUnscopedSavedModels");
			using refresh = vi.spyOn(modelRegistry, "refreshProvider");
			using reserve = vi.spyOn(modelRegistry, "reserveSavedModelRestore");
			let commit: Promise<void> | undefined;
			const { session } = await createAgentSession({
				...sharedRegistrySessionOptions(
					commitSession(`fixture-commit-a/${commitModel}`, `fixture-commit-b/${commitModel}`),
				),
				extensions: [
					async () => {
						commit = queueCommit({ "fixture-commit-b": KEPT });
						hosts.held = true;
						await commit;
					},
				],
			});
			try {
				expect(commit).toBeDefined();
				await commit;
				expect(session.model?.provider).toBe("fixture-commit-b");
				expect(session.model?.id).toBe(commitModel);
				expect(session.model?.baseUrl).toContain(KEPT);
				expect(hosts.afterHold).toEqual([]);
				expect(invalidate).not.toHaveBeenCalled();
				expect(refresh).not.toHaveBeenCalled();
				expect(reserve).not.toHaveBeenCalled();
			} finally {
				await session.dispose();
			}
		});

		for (const phase of ["prompt", "final commit wait"] as const)
			test(`shared restore refuses a withdrawn model during ${phase} instead of admitting an unrelated fallback`, async () => {
				const provider = "fixture-commit";
				await seedProviders({ [provider]: OLD }, { pin: false, keyless: true });
				let prompted = false;
				let listing: Promise<void> | undefined;
				using hosts = recordHosts(() => (prompted ? ["unrelated-model"] : [commitModel]));
				await modelRegistry.refreshProvider(provider, "online", commitScope);
				const wait = modelRegistry.waitForSavedModelCommit.bind(modelRegistry);
				using _wait = vi.spyOn(modelRegistry, "waitForSavedModelCommit").mockImplementation(async () => {
					await wait();
					if (prompted && phase === "final commit wait") {
						listing ??= modelRegistry.refreshProvider(provider, "online", commitScope);
						await listing;
					}
				});
				const selector = phase === "prompt" ? provider : provider.toUpperCase();
				const error = await startupError({
					...sharedRegistrySessionOptions(commitSession(`${selector}/${commitModel}`)),
					systemPrompt: prompt => {
						prompted = true;
						if (phase === "prompt") listing ??= modelRegistry.refreshProvider(provider, "online", commitScope);
						return prompt;
					},
				});
				await listing;
				expect(hosts.seen).toEqual([OLD, OLD]);
				expect(error.message).toContain("Model listings changed during saved model startup");
			});

		async function checkPromptListing(mode: "provider" | "background" | "repeated") {
			const primary = "fixture-commit-a";
			const successor = "fixture-commit-b";
			const kept = "kept.commit.example.test";
			await seedProviders({ [primary]: OLD, [successor]: kept });
			let withdrawn = false;
			using hosts = recordHosts(host => (withdrawn && host === NEW ? ["other-model"] : [commitModel]));
			await modelRegistry.refreshProvider(primary, "online", commitScope);
			await modelRegistry.refreshProvider(successor, "online", commitScope);
			// Change intent support on the new endpoint without changing provider, id or API.
			const available = modelRegistry.getAvailable.bind(modelRegistry);
			using _available = vi
				.spyOn(modelRegistry, "getAvailable")
				.mockImplementation((...args) =>
					available(...args).map(model =>
						model.provider === primary && model.baseUrl.includes(NEW) ? { ...model, name: "DeepSeek" } : model,
					),
				);
			let commit: Promise<void> | undefined;
			let rebuilds = 0;
			const listings: Promise<void>[] = [];
			const options: Parameters<typeof createAgentSession>[0] = {
				...commitSessionOptions(commitSession(`${primary}/${commitModel}`, `${successor}/${commitModel}`)),
				toolNames: ["read"],
				systemPrompt: prompt => {
					if (!commit) commit = queueCommit({ [primary]: NEW, [successor]: kept });
					else if (!withdrawn) {
						if (++rebuilds > 4) throw new Error("Unbounded prompt rebuilds");
						withdrawn = mode !== "repeated";
						if (mode === "background") modelRegistry.refreshInBackground("online", commitScope);
						else listings.push(modelRegistry.refreshProvider(primary, "online", commitScope));
					}
					return prompt;
				},
			};
			if (mode === "repeated") {
				const error = await startupError(options);
				await Promise.all([commit, ...listings]);
				expect(error.message).toContain("Model listings repeatedly changed");
				expect(rebuilds).toBe(3);
				return;
			}
			const { session } = await createAgentSession(options);
			try {
				await Promise.all([commit, ...listings]);
				expect(withdrawn).toBe(true);
				expect(hosts.seen).toContain(NEW);
				expect(session.model).toMatchObject({ provider: successor, id: commitModel });
				expect(session.model?.baseUrl).toContain(kept);
			} finally {
				await session.dispose();
			}
		}

		test("opt-in restore retries the saved chain when an ordinary listing withdraws the exact rebound during prompt rebuild", () =>
			checkPromptListing("provider"));
		test("opt-in restore selects a successor after background withdrawal during prompt rebuild", () =>
			checkPromptListing("background"));
		test("opt-in restore fails closed when every prompt rebuild refreshes unchanged model metadata", () =>
			checkPromptListing("repeated"));

		test("a late shared-registry successor keeps startup and first-turn intent guidance aligned with the tool schema", async () => {
			const KEPT = "kept.commit.example.test";
			const successor = "deepseek-chat";
			await seedProviders({ "fixture-commit-a": OLD, "fixture-commit-b": KEPT });
			using hosts = recordHosts(host => (host === KEPT ? [successor] : [commitModel]));
			await modelRegistry.refreshProvider("fixture-commit-a", "online", commitScope);
			await modelRegistry.refreshProvider("fixture-commit-b", "online", commitScope);
			hosts.held = true;
			const field = `\`${INTENT_FIELD}\``;
			const commits: Promise<void>[] = [];
			let originalMentionsIntent: boolean | undefined;
			const { session } = await createAgentSession({
				...sharedRegistrySessionOptions(
					commitSession(`fixture-commit-a/${commitModel}`, `fixture-commit-b/${successor}`),
				),
				toolNames: ["read"],
				deferMemoryBackendStartup: true,
				systemPrompt: prompt => {
					// Drop the primary after its prompt was built. Interrupt the successor rebuild
					// once more: retrying must not skip that still-valid saved entry.
					originalMentionsIntent ??= prompt.some(block => block.includes(field));
					if (commits.length < 2) commits.push(queueCommit({ "fixture-commit-b": KEPT }));
					return prompt;
				},
			});
			try {
				await Promise.all(commits);
				expect(originalMentionsIntent).toBe(true);
				expect(session.model).toMatchObject({
					provider: "fixture-commit-b",
					id: successor,
					api: "openai-responses",
				});
				expect(session.agent.intentTracing).toBe(true);
				const startupMentionsIntent = session.systemPrompt.some(block => block.includes(field));
				const mock = createMockModel({ handler: { content: ["done"] } });
				session.agent.streamFn = mock.stream;
				await session.agent.prompt("Hello");
				const context = mock.calls[0]!.context;
				const read = context.tools?.find(tool => tool.name === "read");
				const properties = (read?.parameters as { properties?: Record<string, unknown> } | undefined)?.properties;
				expect(properties).toBeDefined();
				expect(properties).not.toHaveProperty(INTENT_FIELD);
				expect(startupMentionsIntent).toBe(false);
				expect(commits).toHaveLength(2);
				expect(context.systemPrompt?.some(block => block.includes(field))).toBe(false);
				expect(hosts.afterHold).toEqual([]);
			} finally {
				await session.dispose();
			}
		});

		for (const policy of ["allowed", "blocked images", "not requested"] as const)
			test(`a late video-capable successor updates startup tools and prompt: ${policy}`, async () => {
				const primary = "fixture-commit";
				await seedProviders({ [primary]: OLD }, { pin: false, keyless: false });
				authStorage.setRuntimeApiKey("openai", "fixture-key");
				using hosts = recordHosts();
				await modelRegistry.refreshProvider(primary, "online", commitScope);
				const manager = commitSession(`${primary}/${commitModel}`, "openai/gpt-6.3-astra");
				const settings = Settings.isolated({ "images.blockImages": policy === "blocked images" });
				let commit: Promise<void> | undefined;
				let originalVideo: boolean | undefined;
				const { session } = await createAgentSession({
					...sharedRegistrySessionOptions(manager, settings),
					toolNames: policy === "not requested" ? ["read"] : ["read", "video_read"],
					systemPrompt: prompt => {
						originalVideo ??= prompt.some(block => block.includes("video_read"));
						commit ??= queueCommit({});
						return prompt;
					},
				});
				try {
					await commit;
					expect(originalVideo).toBe(false);
					expect(session.model?.id).toBe("gpt-6.3-astra");
					expect(session.getActiveToolNames().includes("video_read")).toBe(policy === "allowed");
					expect(session.systemPrompt.some(block => block.includes("video_read"))).toBe(policy === "allowed");
					expect(hosts.seen).toEqual([OLD]);
				} finally {
					await session.dispose();
				}
			});

		for (const state of [
			"current",
			"withdrawn",
			"returned during verification",
			"current before startup",
			"withdrawn before startup",
			"returned during first selection",
			"opt-in returned during verification",
		] as const) {
			const optIn = state === "opt-in returned during verification";
			const beforeStartup = state.endsWith("before startup");
			const initialSelection = beforeStartup || state === "returned during first selection";
			const withdrawn = state.startsWith("withdrawn");
			test(`${optIn ? "opt-in" : "shared"} restore fences a cross-provider successor: ${state}`, async () => {
				const primary = "fixture-commit-a";
				const successor = "fixture-commit-b";
				const last = "fixture-commit-c";
				const kept = "kept.commit.example.test";
				await seedProviders({ [primary]: OLD, [successor]: OLD, [last]: kept });
				const release = Promise.withResolvers<void>();
				const entered = Promise.withResolvers<void>();
				const waiting = Promise.withResolvers<void>();
				let holding = false;
				let listing: Promise<void> | undefined;
				using _hook = hookFetch(async input => {
					const host = new URL(input instanceof Request ? input.url : String(input)).hostname;
					if (host === NEW && holding) {
						entered.resolve();
						await release.promise;
						return Response.json({ data: [{ id: withdrawn ? "other-model" : commitModel }] });
					}
					return Response.json({ data: [{ id: optIn && host === NEW ? "other-model" : commitModel }] });
				});
				for (const provider of [primary, successor, last])
					await modelRegistry.refreshProvider(provider, "online", commitScope);
				using reserve = vi.spyOn(modelRegistry, "reserveSavedModelRestore");
				using refresh = vi.spyOn(modelRegistry, "refreshProvider");
				const startListing = () => {
					holding = true;
					listing = modelRegistry.refreshProvider(successor, "online", commitScope);
				};
				const wait = modelRegistry.waitForSavedModelListings.bind(modelRegistry);
				using _wait = vi.spyOn(modelRegistry, "waitForSavedModelListings").mockImplementation((...providers) => {
					const settled = wait(...providers);
					if (holding && providers.includes(successor)) waiting.resolve();
					return settled;
				});
				const evidence = modelRegistry.hasCurrentModelEvidence.bind(modelRegistry);
				let checks = 0;
				using _evidence = vi
					.spyOn(modelRegistry, "hasCurrentModelEvidence")
					.mockImplementation(async (model, scope) => {
						const verified = await evidence(model, scope);
						if (state.endsWith("returned during verification") && model.provider === last && ++checks === 2)
							startListing();
						return verified;
					});
				const commit = () => queueCommit({ [successor]: NEW, [last]: kept });
				const manager = commitSession(
					`${primary}/${commitModel}`,
					`${successor}/${commitModel}`,
					`${last}/${commitModel}`,
				);
				if (initialSelection) await commit();
				const getKey = modelRegistry.getApiKey.bind(modelRegistry);
				using _key = vi.spyOn(modelRegistry, "getApiKey").mockImplementation(async (...args) => {
					const key = await getKey(...args);
					if (state === "returned during first selection" && args[0].provider === last && !holding) {
						startListing();
					}
					return key;
				});
				const timeout = Promise.withResolvers<never>();
				const timer = setTimeout(() => timeout.reject(new Error("Timed out waiting for successor listing")), 3000);
				if (beforeStartup) {
					startListing();
					try {
						await Promise.race([entered.promise, timeout.promise]);
					} catch (error) {
						release.resolve();
						clearTimeout(timer);
						throw error;
					}
				}
				let extensionLoaded = false;
				const startup = createAgentSession({
					...(optIn ? commitSessionOptions(manager) : sharedRegistrySessionOptions(manager)),
					extensions: [
						async () => {
							extensionLoaded = true;
							if (initialSelection) return;
							await commit();
							// Leave an apparently verified row behind while its replacement listing withdraws it.
							if (state === "withdrawn" || optIn) {
								await modelRegistry.refreshProvider(successor, "online", commitScope);
							}
							if (!state.endsWith("returned during verification")) startListing();
						},
					],
				});
				try {
					const first = await Promise.race([
						Promise.all([entered.promise, waiting.promise]).then(() => "waiting"),
						startup.then(() => "admitted"),
						timeout.promise,
					]);
					expect(first).toBe("waiting");
					expect(extensionLoaded).toBe(!initialSelection);
					if (state === "withdrawn") {
						expect(modelRegistry.find(successor, commitModel, commitScope)?.baseUrl).toContain(NEW);
					}
					release.resolve();
					const [{ session }] = await Promise.race([Promise.all([startup, listing]), timeout.promise]);
					expect(extensionLoaded).toBe(true);
					expect(session.model?.provider).toBe(withdrawn ? last : successor);
					expect(session.model?.id).toBe(commitModel);
					expect(session.model?.baseUrl).toContain(withdrawn ? kept : NEW);
					if (optIn) expect(reserve).toHaveBeenCalled();
					else {
						expect(refresh).toHaveBeenCalledTimes(state === "withdrawn" ? 2 : 1);
						expect(reserve).not.toHaveBeenCalled();
					}
				} finally {
					release.resolve();
					const cleanup = Promise.all([
						listing,
						startup.then(
							({ session }) => session.dispose(),
							() => undefined,
						),
					]);
					await Promise.race([cleanup, timeout.promise]).finally(() => clearTimeout(timer));
				}
			});
		}

		for (const state of ["missing", "retained"] as const)
			test(`shared restore fences a pending listing for a ${state} primary`, async () => {
				const provider = "fixture-commit";
				await seedProviders({ [provider]: OLD });
				const release = Promise.withResolvers<void>();
				const waiting = Promise.withResolvers<void>();
				let listing: Promise<void> | undefined;
				let holding = false;
				using _hook = hookFetch(async () => {
					if (holding) await release.promise;
					return Response.json({ data: [{ id: holding && state === "retained" ? "other-model" : commitModel }] });
				});
				await modelRegistry.refreshProvider(provider, "online", commitScope);
				const startListing = () => {
					holding = true;
					listing = modelRegistry.refreshProvider(provider, "online", commitScope);
				};
				const wait = modelRegistry.waitForSavedModelListings.bind(modelRegistry);
				using _wait = vi.spyOn(modelRegistry, "waitForSavedModelListings").mockImplementation((...providers) => {
					const settled = wait(...providers);
					if (listing) waiting.resolve();
					return settled;
				});
				const evidence = modelRegistry.hasCurrentModelEvidence.bind(modelRegistry);
				let retained = false;
				using _evidence = vi
					.spyOn(modelRegistry, "hasCurrentModelEvidence")
					.mockImplementation(async (model, scope) => {
						const verified = await evidence(model, scope);
						if (verified && state === "retained" && model.baseUrl.includes(NEW)) retained = true;
						return verified;
					});
				const waitCommit = modelRegistry.waitForSavedModelCommit.bind(modelRegistry);
				using _commit = vi.spyOn(modelRegistry, "waitForSavedModelCommit").mockImplementation(async () => {
					if (retained && !listing) startListing();
					await waitCommit();
				});
				const startup = createAgentSession({
					...sharedRegistrySessionOptions(commitSession(`${provider}/${commitModel}`)),
					extensions: [
						async () => {
							await queueCommit({ [provider]: NEW });
							if (state === "missing") startListing();
							else await modelRegistry.refreshProvider(provider, "online", commitScope);
						},
					],
				});
				try {
					const first = await Promise.race([
						waiting.promise.then(() => "waiting"),
						startup.then(() => "admitted"),
					]);
					expect(first).toBe("waiting");
					release.resolve();
					await listing;
					if (state === "missing") expect((await startup).session.model?.baseUrl).toContain(NEW);
					else await expect(startup).rejects.toThrow(`Model ${provider}/${commitModel} is no longer available`);
				} finally {
					release.resolve();
					await startup.then(
						({ session }) => session.dispose(),
						() => undefined,
					);
				}
			});

		for (const restorePrimary of [false, true])
			test(`a missing primary excluded by a current listing ${restorePrimary ? "wins again if restored during successor preparation" : "allows its saved successor"}`, async () => {
				const provider = "fixture-commit";
				const successor = "successor-model";
				await seedProviders({ [provider]: OLD });
				using hosts = recordHosts(host => (host === NEW ? [successor] : [commitModel, successor]));
				await modelRegistry.refreshProvider(provider, "online", commitScope);
				let excluded = false;
				let restored = false;
				const exclusion = modelRegistry.isModelExcludedByCurrentEndpoint.bind(modelRegistry);
				using _exclusion = vi
					.spyOn(modelRegistry, "isModelExcludedByCurrentEndpoint")
					.mockImplementation(async (model, scope) => {
						excluded = await exclusion(model, scope);
						return excluded;
					});
				const wait = modelRegistry.waitForSavedModelCommit.bind(modelRegistry);
				using _wait = vi.spyOn(modelRegistry, "waitForSavedModelCommit").mockImplementation(async () => {
					if (restorePrimary && excluded && !restored) {
						restored = true;
						await queueCommit({ [provider]: OLD });
						await modelRegistry.refreshProvider(provider, "online", commitScope);
					}
					await wait();
				});
				const { session } = await createAgentSession({
					...sharedRegistrySessionOptions(commitSession(`${provider}/${commitModel}`, `${provider}/${successor}`)),
					extensions: [
						async () => {
							await queueCommit({ [provider]: NEW });
							await modelRegistry.refreshProvider(provider, "online", commitScope);
							expect(modelRegistry.find(provider, commitModel, commitScope)).toBeUndefined();
						},
					],
				});
				try {
					expect(hosts.seen).toEqual(restorePrimary ? [OLD, NEW, OLD] : [OLD, NEW]);
					expect(restored).toBe(restorePrimary);
					expect(session.model?.id).toBe(restorePrimary ? commitModel : successor);
					expect(session.model?.baseUrl).toContain(restorePrimary ? OLD : NEW);
				} finally {
					await session.dispose();
				}
			});

		for (const failure of ["missing", "rejected"] as const) {
			test(`a ${failure} scoped credential cannot borrow another scope's listing`, async () => {
				const provider = "fixture-commit";
				await seedProviders({ [provider]: OLD });
				using hosts = recordHosts(host => (host === OLD ? [commitModel] : ["successor"]));
				await modelRegistry.refreshProvider(provider, "online", commitScope);
				const selected = modelRegistry.find(provider, commitModel, commitScope)!;
				await queueCommit({ [provider]: NEW });
				await modelRegistry.refreshProvider(provider, "online", commitScope);
				const successor = modelRegistry.find(provider, "successor", commitScope)!;
				expect(hosts.seen).toEqual([OLD, NEW]);
				expect(await modelRegistry.isModelExcludedByCurrentEndpoint(selected, commitScope)).toBe(true);
				expect(await modelRegistry.hasCurrentModelEvidence(successor, commitScope)).toBe(true);
				const lookup = modelRegistry.getApiKeyForProvider.bind(modelRegistry);
				using _lookup = vi.spyOn(modelRegistry, "getApiKeyForProvider").mockImplementation(async (...args) => {
					if (args[1] !== "unresolved-scope") return lookup(...args);
					if (failure === "rejected") throw new Error("Fixture selector unavailable");
					return undefined;
				});
				expect(await modelRegistry.isModelExcludedByCurrentEndpoint(selected, "unresolved-scope")).toBe(false);
				expect(await modelRegistry.hasCurrentModelEvidence(successor, "unresolved-scope")).toBe(false);
			});
		}

		test("a catalog row excluded by the current listing allows its saved successor", async () => {
			const provider = "fixture-commit";
			const successor = "successor-model";
			await seedProviders({ [provider]: NEW });
			let ids = [commitModel, successor];
			using _hook = hookFetch(() => Response.json({ data: ids.map(id => ({ id })) }));
			await modelRegistry.refreshProvider(provider, "online", commitScope);
			const { session } = await createAgentSession({
				...sharedRegistrySessionOptions(commitSession(`${provider}/${commitModel}`, `${provider}/${successor}`)),
				extensions: [
					async () => {
						await queueCommit({ [provider]: NEW });
						ids = [successor];
						await modelRegistry.refreshProvider(provider, "online", commitScope);
						// The stale row survives the commit; only the fresh listing excludes it.
						expect(modelRegistry.find(provider, commitModel, commitScope)).toBeDefined();
						expect(
							await modelRegistry.isModelExcludedByCurrentEndpoint(
								modelRegistry.find(provider, commitModel, commitScope)!,
								commitScope,
							),
						).toBe(true);
					},
				],
			});
			try {
				expect(session.model).toMatchObject({ provider, id: successor });
				expect(session.model?.baseUrl).toContain(NEW);
			} finally {
				await session.dispose();
			}
		});

		test("a saved-chain successor regains video_read filtered out for the primary model", async () => {
			const provider = "fixture-commit";
			const successor = "openai/gpt-6.3-astra";
			authStorage.setRuntimeApiKey("openai", "openai-key");
			await seedProviders({ [provider]: NEW });
			let ids = [commitModel];
			using _hook = hookFetch(() => Response.json({ data: ids.map(id => ({ id })) }));
			await modelRegistry.refreshProvider(provider, "online", commitScope);
			let initialMentionsVideo: boolean | undefined;
			const { session } = await createAgentSession({
				...sharedRegistrySessionOptions(commitSession(`${provider}/${commitModel}`, successor)),
				toolNames: ["video_read"],
				systemPrompt: prompt => {
					initialMentionsVideo ??= prompt.some(block => block.includes("video_read"));
					return prompt;
				},
				extensions: [
					async () => {
						await queueCommit({ [provider]: NEW });
						ids = ["other-model"];
						await modelRegistry.refreshProvider(provider, "online", commitScope);
						const stale = modelRegistry.find(provider, commitModel, commitScope);
						expect(stale).toBeDefined();
						expect(await modelRegistry.isModelExcludedByCurrentEndpoint(stale!, commitScope)).toBe(true);
					},
				],
			});
			try {
				expect(initialMentionsVideo).toBe(false);
				expect(session.model).toMatchObject({ provider: "openai", id: "gpt-6.3-astra" });
				expect(session.getActiveToolNames()).toContain("video_read");
				expect(session.systemPrompt.some(block => block.includes("video_read"))).toBe(true);
			} finally {
				await session.dispose();
			}
		});

		test("a saved-model rebind to a sampled-frame endpoint keeps video_read in the final tools and prompt", async () => {
			const proxy = "proxy.commit.example.test";
			await seedProviders({ openai: "api.openai.com" });
			await authStorage.set("openai", [
				{ type: "api_key", key: "fixture-key", origin: "https://api.openai.com" },
				{ type: "api_key", key: "fixture-key", origin: `https://${proxy}` },
			]);
			authStorage.setSessionCredentialAuto("openai", commitScope);
			using _hook = hookFetch(() => Response.json({ data: [{ id: "gpt-6.3-astra" }] }));
			await modelRegistry.refreshProvider("openai", "online", commitScope);
			let initialMentionsVideo: boolean | undefined;
			const { session } = await createAgentSession({
				...sharedRegistrySessionOptions(commitSession("openai/gpt-6.3-astra")),
				toolNames: ["video_read"],
				systemPrompt: prompt => {
					initialMentionsVideo ??= prompt.some(block => block.includes("video_read"));
					return prompt;
				},
				extensions: [
					async () => {
						await queueCommit({ openai: proxy });
					},
				],
			});
			try {
				expect(initialMentionsVideo).toBe(true);
				expect(session.model).toMatchObject({ provider: "openai", id: "gpt-6.3-astra" });
				expect(session.model?.baseUrl).toContain(proxy);
				expect(session.getActiveToolNames()).toContain("video_read");
				expect(session.systemPrompt.some(block => block.includes("video_read"))).toBe(true);
			} finally {
				await session.dispose();
			}
		});

		for (const result of [
			"restored",
			"503",
			"restored without successor credentials",
			"successor withdrawn",
		] as const)
			test(`an ordinary primary refresh during successor authentication: ${result}`, async () => {
				const primary = "fixture-commit-a";
				const successor = "fixture-commit-b";
				const kept = "kept.commit.example.test";
				await seedProviders({ [primary]: OLD, [successor]: kept });
				let excluded = false;
				let refreshing = false;
				let servedRefresh = false;
				let successorVerified = false;
				const evidence = modelRegistry.hasCurrentModelEvidence.bind(modelRegistry);
				using _evidence = vi
					.spyOn(modelRegistry, "hasCurrentModelEvidence")
					.mockImplementation(async (model, scope) => {
						const verified = await evidence(model, scope);
						if (excluded && model.provider === successor && scope === commitScope && verified)
							successorVerified = true;
						return verified;
					});
				using _hook = hookFetch(input => {
					const host = new URL(input instanceof Request ? input.url : String(input)).hostname;
					if (host === kept && refreshing && result === "successor withdrawn") {
						servedRefresh = true;
						return Response.json({ data: [{ id: "other-model" }] });
					}
					if (host === OLD || host === kept) return Response.json({ data: [{ id: commitModel }] });
					if (host !== NEW) throw new Error(`Unexpected catalog host: ${host}`);
					if (!refreshing || result === "successor withdrawn")
						return Response.json({ data: [{ id: "other-model" }] });
					servedRefresh = true;
					if (result === "503") return new Response("unavailable", { status: 503 });
					return Response.json({ data: [{ id: commitModel }] });
				});
				await modelRegistry.refreshProvider(primary, "online", commitScope);
				await modelRegistry.refreshProvider(successor, "online", commitScope);
				const getApiKey = modelRegistry.getApiKey.bind(modelRegistry);
				using _key = vi.spyOn(modelRegistry, "getApiKey").mockImplementation(async (model, scope, options) => {
					if (successorVerified && !refreshing && model.provider === successor && scope === commitScope) {
						refreshing = true;
						// Another caller refreshes the shared catalog without committing configuration.
						await modelRegistry.refreshProvider(
							result === "successor withdrawn" ? successor : primary,
							"online",
							commitScope,
						);
						if (result === "restored without successor credentials") return undefined;
					}
					return getApiKey(model, scope, options);
				});
				const options = {
					...sharedRegistrySessionOptions(
						commitSession(`${primary}/${commitModel}`, `${successor}/${commitModel}`),
					),
					extensions: [
						async () => {
							await queueCommit({ [primary]: NEW, [successor]: kept });
							await modelRegistry.refreshProvider(primary, "online", commitScope);
							expect(modelRegistry.find(primary, commitModel, commitScope)).toBeUndefined();
							excluded = true;
						},
					],
				};
				if (result === "503" || result === "successor withdrawn") {
					const error = await startupError(options);
					expect(error.message).toContain(`Model ${primary}/${commitModel} is no longer available`);
				} else {
					const { session } = await createAgentSession(options);
					try {
						expect(session.model).toMatchObject({ provider: primary, id: commitModel });
						expect(session.model?.baseUrl).toContain(NEW);
					} finally {
						await session.dispose();
					}
				}
				expect(successorVerified).toBe(true);
				expect(servedRefresh).toBe(true);
			});

		for (const result of [
			"restored",
			"overlapping",
			"503",
			"excluded",
			"full restored",
			"full 503",
			"full rejected",
		] as const)
			test(`a primary listing held past final successor exclusion: ${result}`, async () => {
				const primary = "fixture-commit-a";
				const successor = "fixture-commit-b";
				const kept = "kept.commit.example.test";
				await seedProviders({ [primary]: OLD, [successor]: kept });
				const entered = Promise.withResolvers<void>();
				const release = Promise.withResolvers<void>();
				const waiting = Promise.withResolvers<void>();
				const refreshes: Promise<void>[] = [];
				const rejection = new Error("fixture discovery preflight failed");
				using preflight = vi.spyOn(modelRegistry.authStorage, "getProviderOAuthRefreshGeneration");
				let requests = 0;
				using _fetch = hookFetch(async input => {
					const host = new URL(input instanceof Request ? input.url : String(input)).hostname;
					if (host === OLD || host === kept) return Response.json({ data: [{ id: commitModel }] });
					if (host !== NEW) throw new Error(`Unexpected catalog host: ${host}`);
					if (!refreshes.length) return Response.json({ data: [{ id: "other-model" }] });
					requests++;
					entered.resolve();
					await release.promise;
					if (result === "503" || result === "full 503") return new Response("unavailable", { status: 503 });
					const excluded = result === "excluded" || (result === "overlapping" && requests === 1);
					return Response.json({ data: [{ id: excluded ? "other-model" : commitModel }] });
				});
				await modelRegistry.refreshProvider(primary, "online", commitScope);
				await modelRegistry.refreshProvider(successor, "online", commitScope);
				const excluded = modelRegistry.isModelExcludedByCurrentEndpoint.bind(modelRegistry);
				let exclusions = 0;
				using _excluded = vi
					.spyOn(modelRegistry, "isModelExcludedByCurrentEndpoint")
					.mockImplementation(async (model, scope) => {
						const removed = await excluded(model, scope);
						// The second exclusion is the final async check, after successor authentication.
						if (removed && model.provider === primary && scope === commitScope && ++exclusions === 2) {
							if (result === "full rejected") {
								// Hold the real queue slot, then reject before discovery can replace old evidence.
								refreshes.push(modelRegistry.refresh("online", commitScope, release.promise));
							} else {
								refreshes.push(
									result.startsWith("full ")
										? modelRegistry.refresh("online", commitScope)
										: modelRegistry.refreshProvider(primary, "online", commitScope),
								);
								await Promise.race([entered.promise, ...refreshes]);
							}
							if (result === "overlapping")
								refreshes.push(modelRegistry.refreshProvider(primary, "online", commitScope));
						}
						return removed;
					});
				const wait = modelRegistry.waitForSavedModelListings.bind(modelRegistry);
				using _wait = vi.spyOn(modelRegistry, "waitForSavedModelListings").mockImplementation((...providers) => {
					const settled = wait(...providers);
					if (refreshes.length) waiting.resolve();
					return settled;
				});
				const startup = createAgentSession({
					...sharedRegistrySessionOptions(
						commitSession(`${primary}/${commitModel}`, `${successor}/${commitModel}`),
					),
					extensions: [
						async () => {
							await queueCommit({ [primary]: NEW, [successor]: kept });
							await modelRegistry.refreshProvider(primary, "online", commitScope);
						},
					],
				});
				try {
					const first = await Promise.race([
						waiting.promise.then(() => "waiting"),
						startup.then(() => "admitted"),
					]);
					expect(first).toBe("waiting");
					if (result === "full rejected") {
						preflight.mockImplementationOnce(() => {
							throw rejection;
						});
					}
					release.resolve();
					if (result === "full rejected") await expect(Promise.all(refreshes)).rejects.toBe(rejection);
					else await Promise.all(refreshes);
					if (result === "503" || result === "full 503" || result === "full rejected") {
						await expect(startup).rejects.toThrow(`Model ${primary}/${commitModel} is no longer available`);
					} else {
						expect((await startup).session.model?.provider).toBe(result === "excluded" ? successor : primary);
					}
					if (result !== "full rejected") expect(requests).toBe(result === "overlapping" ? 2 : 1);
				} finally {
					entered.resolve();
					waiting.resolve();
					release.resolve();
					await startup.then(
						({ session }) => session.dispose(),
						() => undefined,
					);
					await Promise.allSettled(refreshes);
				}
			});

		test("a failed changed-endpoint listing cannot turn cache eviction into proof of removal", async () => {
			const KEPT = "kept.commit.example.test";
			await seedProviders({ "fixture-commit-a": OLD, "fixture-commit-b": KEPT }, { pin: false, keyless: false });
			const seen: string[] = [];
			using _hook = hookFetch(input => {
				const host = new URL(input instanceof Request ? input.url : String(input)).hostname;
				seen.push(host);
				if (host === NEW) return new Response("unavailable", { status: 503 });
				return Response.json({ data: [{ id: commitModel }] });
			});
			await modelRegistry.refreshProvider("fixture-commit-a", "online", commitScope);
			await modelRegistry.refreshProvider("fixture-commit-b", "online", commitScope);
			const error = await startupError({
				...commitSessionOptions(
					commitSession(`fixture-commit-a/${commitModel}`, `fixture-commit-b/${commitModel}`),
				),
				extensions: [
					async () => {
						seen.length = 0;
						await queueCommit({ "fixture-commit-a": NEW, "fixture-commit-b": KEPT });
					},
				],
			});
			expect(error.message).toContain(`Model fixture-commit-a/${commitModel} is no longer available`);
			expect(seen).toContain(NEW);
			expect(seen).not.toContain(KEPT);
			expect(modelRegistry.find("fixture-commit-a", commitModel, commitScope)).toBeUndefined();
		});

		test("a failed current-endpoint listing keeps an authenticated cached primary instead of using a successor", async () => {
			const KEPT = "kept.commit.example.test";
			await seedProviders({ "fixture-commit-a": OLD, "fixture-commit-b": KEPT }, { pin: false, keyless: false });
			let failPrimary = false;
			const hosts = { held: false, seen: [] as string[], afterHold: [] as string[] };
			using _hook = hookFetch(input => {
				const host = new URL(input instanceof Request ? input.url : String(input)).hostname;
				hosts.seen.push(host);
				if (hosts.held) hosts.afterHold.push(host);
				if (failPrimary && host === OLD) return new Response("unavailable", { status: 503 });
				return Response.json({ data: [{ id: commitModel }] });
			});
			await modelRegistry.refreshProvider("fixture-commit-a", "online", commitScope);
			await modelRegistry.refreshProvider("fixture-commit-b", "online", commitScope);
			let commit: Promise<void> | undefined;
			const error = await startupError({
				...commitSessionOptions(
					commitSession(`fixture-commit-a/${commitModel}`, `fixture-commit-b/${commitModel}`),
				),
				extensions: [
					async () => {
						failPrimary = true;
						await modelRegistry.refreshProvider("fixture-commit-a", "online", commitScope);
						commit = queueCommit({ "fixture-commit-a": OLD, "fixture-commit-b": KEPT });
						hosts.held = true;
						await commit;
					},
				],
			});
			expect(commit).toBeDefined();
			await commit;
			expect(error.message).toContain(`Model fixture-commit-a/${commitModel} is no longer available`);
			expect(hosts.afterHold).toContain(OLD);
			expect(hosts.afterHold).not.toContain(KEPT);
		});

		test("a shared registry fails closed on an authenticated cached primary without current-endpoint evidence", async () => {
			const KEPT = "kept.commit.example.test";
			await seedProviders({ "fixture-commit-a": OLD, "fixture-commit-b": KEPT }, { pin: false, keyless: false });
			let failPrimary = false;
			const hosts = { held: false, seen: [] as string[], afterHold: [] as string[] };
			using _hook = hookFetch(input => {
				const host = new URL(input instanceof Request ? input.url : String(input)).hostname;
				hosts.seen.push(host);
				if (hosts.held) hosts.afterHold.push(host);
				if (failPrimary && host === OLD) return new Response("unavailable", { status: 503 });
				return Response.json({ data: [{ id: commitModel }] });
			});
			await modelRegistry.refreshProvider("fixture-commit-a", "online", commitScope);
			await modelRegistry.refreshProvider("fixture-commit-b", "online", commitScope);
			failPrimary = true;
			await modelRegistry.refreshProvider("fixture-commit-a", "online", commitScope);
			using refresh = vi.spyOn(modelRegistry, "refreshProvider");
			using reserve = vi.spyOn(modelRegistry, "reserveSavedModelRestore");
			using invalidate = vi.spyOn(modelRegistry, "invalidateUnscopedSavedModels");
			let commit: Promise<void> | undefined;
			const error = await startupError({
				...sharedRegistrySessionOptions(
					commitSession(`fixture-commit-a/${commitModel}`, `fixture-commit-b/${commitModel}`),
				),
				extensions: [
					async () => {
						commit = queueCommit({ "fixture-commit-a": OLD, "fixture-commit-b": KEPT });
						hosts.held = true;
						await commit;
					},
				],
			});
			expect(commit).toBeDefined();
			await commit;
			expect(error.message).toContain(`Model fixture-commit-a/${commitModel} is no longer available`);
			expect(refresh).not.toHaveBeenCalled();
			expect(reserve).not.toHaveBeenCalled();
			expect(invalidate).not.toHaveBeenCalled();
			expect(hosts.afterHold).toEqual([]);
		});

		test("a shared registry waits for a post-commit provider listing before rejecting a saved model", async () => {
			await seedProviders({ "fixture-commit": OLD });
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			using _hook = hookFetch(async input => {
				const host = new URL(input instanceof Request ? input.url : String(input)).hostname;
				if (host === NEW) {
					entered.resolve();
					await release.promise;
				}
				return Response.json({ data: [{ id: commitModel }] });
			});
			await modelRegistry.refreshProvider("fixture-commit", "online", commitScope);
			using invalidate = vi.spyOn(modelRegistry, "invalidateUnscopedSavedModels");
			using reserve = vi.spyOn(modelRegistry, "reserveSavedModelRestore");
			using refresh = vi.spyOn(modelRegistry, "refreshProvider");
			const waiting = Promise.withResolvers<void>();
			const waitListings = modelRegistry.waitForSavedModelListings.bind(modelRegistry);
			let commit: Promise<void> | undefined;
			let listing: Promise<void> | undefined;
			using _wait = vi.spyOn(modelRegistry, "waitForSavedModelListings").mockImplementation((...providers) => {
				const settled = waitListings(...providers);
				if (listing && providers.includes("fixture-commit")) waiting.resolve();
				return settled;
			});
			let armed = false;
			const waitCommit = modelRegistry.waitForSavedModelCommit.bind(modelRegistry);
			using _waitCommit = vi.spyOn(modelRegistry, "waitForSavedModelCommit").mockImplementation(async () => {
				await waitCommit();
				if (armed && !listing) {
					// Provider setup starts the changed provider's listing after the commit reload.
					listing = modelRegistry.refreshProvider("fixture-commit", "online", commitScope);
					await entered.promise;
				}
			});
			let session: AgentSession | undefined;
			const sessionPromise = createAgentSession({
				...sharedRegistrySessionOptions(commitSession(`fixture-commit/${commitModel}`)),
				extensions: [
					async () => {
						commit = queueCommit({ "fixture-commit": NEW });
						await commit;
						armed = true;
					},
				],
			});
			try {
				const outcome = await Promise.race([
					waiting.promise.then(() => ({ kind: "waiting" as const })),
					sessionPromise.then(
						result => {
							session = result.session;
							return { kind: "session" as const };
						},
						error => ({ kind: "error" as const, error }),
					),
				]);
				expect(outcome.kind).toBe("waiting");
				release.resolve();
				await listing;
				const result = await sessionPromise;
				session = result.session;
				expect(result.session.model).toMatchObject({ provider: "fixture-commit", id: commitModel });
				expect(result.session.model?.baseUrl).toContain(NEW);
				expect(refresh).toHaveBeenCalledTimes(1);
				expect(invalidate).not.toHaveBeenCalled();
				expect(reserve).not.toHaveBeenCalled();
			} finally {
				release.resolve();
				await listing?.catch(() => undefined);
				await commit?.catch(() => undefined);
				await sessionPromise.then(
					result => {
						session ??= result.session;
					},
					() => undefined,
				);
				await session?.dispose();
			}
		});

		for (const removed of [false, true])
			test(`a shared registry waits for an unawaited extension commit (${removed ? "removed provider" : "unverified new endpoint"})`, async () => {
				const DROPPED = "dropped.commit.example.test";
				const KEPT = "kept.commit.example.test";
				await seedProviders({ "fixture-commit-a": OLD, "fixture-commit-b": KEPT });
				using hosts = recordHosts(host => (host === DROPPED ? ["other-model"] : [commitModel]));
				await modelRegistry.refreshProvider("fixture-commit-a", "online", commitScope);
				await modelRegistry.refreshProvider("fixture-commit-b", "online", commitScope);
				using invalidate = vi.spyOn(modelRegistry, "invalidateUnscopedSavedModels");
				using refresh = vi.spyOn(modelRegistry, "refreshProvider");
				using reserve = vi.spyOn(modelRegistry, "reserveSavedModelRestore");
				const written = Promise.withResolvers<void>();
				const waiting = Promise.withResolvers<void>();
				const wait = modelRegistry.waitForSavedModelCommit.bind(modelRegistry);
				using _wait = vi.spyOn(modelRegistry, "waitForSavedModelCommit").mockImplementation(async () => {
					waiting.resolve();
					await wait();
				});
				let commit: Promise<void> | undefined;
				let settled = false;
				const sessionPromise = createAgentSession({
					...sharedRegistrySessionOptions(
						commitSession(`fixture-commit-a/${commitModel}`, `fixture-commit-b/${commitModel}`),
					),
					extensions: [
						() => {
							commit = modelRegistry.refresh("offline", commitScope, written.promise);
							writeProviders(
								removed
									? { "fixture-commit-b": KEPT }
									: { "fixture-commit-a": DROPPED, "fixture-commit-b": KEPT },
							);
							hosts.held = true;
						},
					],
				});
				void sessionPromise.then(
					() => {
						settled = true;
					},
					() => {
						settled = true;
					},
				);
				try {
					await waiting.promise;
					expect(settled).toBe(false);
					expect(hosts.afterHold).toEqual([]);
					written.resolve();
					await commit;
					if (!removed) {
						await expect(sessionPromise).rejects.toThrow(
							`Model fixture-commit-a/${commitModel} is no longer available`,
						);
						expect(hosts.afterHold).toEqual([]);
						expect(invalidate).not.toHaveBeenCalled();
						expect(refresh).not.toHaveBeenCalled();
						expect(reserve).not.toHaveBeenCalled();
						return;
					}
					const { session } = await sessionPromise;
					try {
						expect(session.model?.provider).toBe("fixture-commit-b");
						expect(session.model?.id).toBe(commitModel);
						expect(session.model?.baseUrl).toContain(KEPT);
						expect(hosts.afterHold).toEqual([]);
						expect(invalidate).not.toHaveBeenCalled();
						expect(refresh).not.toHaveBeenCalled();
						expect(reserve).not.toHaveBeenCalled();
					} finally {
						await session.dispose();
					}
				} finally {
					written.resolve();
					await commit?.catch(() => undefined);
				}
			});

		test("a shared registry rejects a reload that failed before the resume baseline", async () => {
			await seedProviders({ "fixture-commit": OLD });
			using hosts = recordHosts();
			await modelRegistry.refreshProvider("fixture-commit", "online", commitScope);
			const options = sharedRegistrySessionOptions(commitSession(`fixture-commit/${commitModel}`));
			using reloads = vi.spyOn(ConfigFile.prototype, "getMtimeMs");
			const commit = queueCommit({ "fixture-commit": NEW });
			reloads.mockImplementationOnce(() => {
				throw new Error("fixture reload failure");
			});
			await expect(commit).rejects.toThrow("fixture reload failure");
			hosts.held = true;
			const error = await startupError(options);
			expect(error.message).toContain("could not be reloaded");
			expect(hosts.afterHold).toEqual([]);
		});

		test("a shared registry rejects a failed extension commit reload without mutating itself", async () => {
			await seedProviders({ "fixture-commit": OLD });
			using hosts = recordHosts();
			await modelRegistry.refreshProvider("fixture-commit", "online", commitScope);
			using invalidate = vi.spyOn(modelRegistry, "invalidateUnscopedSavedModels");
			using refresh = vi.spyOn(modelRegistry, "refreshProvider");
			using reserve = vi.spyOn(modelRegistry, "reserveSavedModelRestore");
			using reloads = vi.spyOn(ConfigFile.prototype, "getMtimeMs");
			let commit: Promise<void> | undefined;
			const error = await startupError({
				...sharedRegistrySessionOptions(commitSession(`fixture-commit/${commitModel}`)),
				extensions: [
					() => {
						commit = queueCommit({ "fixture-commit": NEW });
						commit.catch(() => undefined);
						hosts.held = true;
						reloads.mockImplementationOnce(() => {
							throw new Error("fixture reload failure");
						});
					},
				],
			});
			expect(error.message).toContain("could not be reloaded");
			await commit?.catch(() => undefined);
			expect(hosts.afterHold).toEqual([]);
			expect(invalidate).not.toHaveBeenCalled();
			expect(refresh).not.toHaveBeenCalled();
			expect(reserve).not.toHaveBeenCalled();
		});

		test("a late failed commit fails a model-less shared restore without hiding its diagnostic", async () => {
			await seedProviders({ "fixture-commit": OLD });
			using hosts = recordHosts();
			await modelRegistry.refreshProvider("fixture-commit", "online", commitScope);
			using reloads = vi.spyOn(ConfigFile.prototype, "getMtimeMs");
			let commit: Promise<void> | undefined;
			const profiles = modelRegistry.getModelProfiles.bind(modelRegistry);
			using _profiles = vi.spyOn(modelRegistry, "getModelProfiles").mockImplementation(() => {
				if (!commit) {
					commit = queueCommit({ "fixture-commit": NEW });
					commit.catch(() => undefined);
					hosts.held = true;
					reloads.mockImplementationOnce(() => {
						throw new Error("fixture reload failure");
					});
				}
				return profiles();
			});
			const error = await startupError(
				sharedRegistrySessionOptions(unavailablePinSession(`fixture-commit/${commitModel}`)),
			);
			expect(error.message).toContain("could not be reloaded");
			expect(commit).toBeDefined();
			await commit?.catch(() => undefined);
			expect(hosts.afterHold).toEqual([]);
		});

		test("an ordinary prompt-time listing preserves a model-less shared credential diagnostic", async () => {
			const provider = "fixture-commit";
			await seedProviders({ [provider]: OLD });
			using hosts = recordHosts();
			await modelRegistry.refreshProvider(provider, "online", commitScope);
			let listing: Promise<void> | undefined;
			const { session, modelFallbackMessage } = await createAgentSession({
				...sharedRegistrySessionOptions(unavailablePinSession(`${provider}/${commitModel}`)),
				systemPrompt: prompt => {
					listing ??= modelRegistry.refreshProvider(provider, "online", "other-scope");
					return prompt;
				},
			});
			try {
				expect(listing).toBeDefined();
				await listing;
				expect(hosts.seen).toEqual([OLD, OLD]);
				expect(session.model).toBeUndefined();
				expect(modelFallbackMessage).toContain("Re-pin a credential or select AUTO explicitly");
				expect(authStorage.hasSessionCredentialUnavailable(provider, commitScope)).toBe(true);
			} finally {
				await session.dispose();
			}
		});

		test("a late successful commit preserves a model-less shared credential diagnostic", async () => {
			await seedProviders({ "fixture-commit": OLD });
			using hosts = recordHosts();
			await modelRegistry.refreshProvider("fixture-commit", "online", commitScope);
			let commit: Promise<void> | undefined;
			const profiles = modelRegistry.getModelProfiles.bind(modelRegistry);
			using _profiles = vi.spyOn(modelRegistry, "getModelProfiles").mockImplementation(() => {
				if (!commit) {
					commit = queueCommit({ "fixture-commit": NEW });
					hosts.held = true;
				}
				return profiles();
			});
			const { session, modelFallbackMessage } = await createAgentSession(
				sharedRegistrySessionOptions(unavailablePinSession(`fixture-commit/${commitModel}`)),
			);
			try {
				expect(commit).toBeDefined();
				await commit;
				expect(session.model).toBeUndefined();
				expect(modelFallbackMessage).toContain("Saved session credential is unavailable");
				expect(modelFallbackMessage).toContain("Re-pin a credential or select AUTO explicitly");
				expect(authStorage.hasSessionCredentialUnavailable("fixture-commit", commitScope)).toBe(true);
			} finally {
				await session.dispose();
			}
		});

		test("an extension-time commit whose reload fails rejects startup without OLD discovery", async () => {
			await seedProviders({ "fixture-commit": OLD });
			using hosts = recordHosts();
			using reloads = vi.spyOn(ConfigFile.prototype, "getMtimeMs");
			let commit: Promise<void> | undefined;
			const error = await startupError({
				...commitSessionOptions(commitSession(`fixture-commit/${commitModel}`)),
				extensions: [
					() => {
						commit = queueCommit({ "fixture-commit": NEW });
						commit.catch(() => undefined);
						hosts.held = true;
						// The commit's static reload is the next models.yml stat.
						reloads.mockImplementationOnce(() => {
							throw new Error("fixture reload failure");
						});
					},
				],
			});
			expect(error.message).toContain("could not be reloaded");
			expect(hosts.seen[0]).toBe(OLD);
			expect(hosts.afterHold).toEqual([]);
		});

		test("an interrupted restore may select an explicitly persisted fallback chain entry", async () => {
			await seedProviders({ "fixture-commit": OLD });
			using hosts = recordHosts();
			const invalidate = modelRegistry.invalidateUnscopedSavedModels.bind(modelRegistry);
			let commit: Promise<void> | undefined;
			using _cleanup = vi
				.spyOn(modelRegistry, "invalidateUnscopedSavedModels")
				.mockImplementation(async (provider, scope) => {
					const removed = await invalidate(provider, scope);
					if (!commit) {
						commit = queueCommit({ "fixture-commit": NEW });
						hosts.held = true;
					}
					return removed;
				});
			const { session } = await createAgentSession(
				commitSessionOptions(commitSession("fixture-commit/missing-model", `fixture-commit/${commitModel}`)),
			);
			try {
				await commit;
				expect(session.model?.id).toBe(commitModel);
				expect(session.model?.baseUrl).toContain(NEW);
				expect(hosts.afterHold).not.toContain(OLD);
			} finally {
				await session.dispose();
			}
		});

		test("an interrupted restore accepts a profile-owned glob resolving to a matching concrete id", async () => {
			const profileName = "fixture-glob-profile";
			const globEntry = "fixture-commit/commit*";
			const profile: ModelProfileDefinition = {
				name: profileName,
				source: "user",
				requiredProviders: [],
				modelMapping: { default: globEntry },
			};
			await seedProviders({ "fixture-commit": OLD });
			const profiles = modelRegistry.getModelProfiles.bind(modelRegistry);
			using _profiles = vi.spyOn(modelRegistry, "getModelProfiles").mockImplementation(() => {
				const next = new Map(profiles());
				next.set(profileName, profile);
				return next;
			});
			using hosts = recordHosts();
			const invalidate = modelRegistry.invalidateUnscopedSavedModels.bind(modelRegistry);
			let commit: Promise<void> | undefined;
			using _cleanup = vi
				.spyOn(modelRegistry, "invalidateUnscopedSavedModels")
				.mockImplementation(async (provider, scope) => {
					const removed = await invalidate(provider, scope);
					if (!commit) {
						commit = queueCommit({ "fixture-commit": NEW });
						hosts.held = true;
					}
					return removed;
				});
			const manager = commitSession(globEntry);
			manager.appendConfiguredModelChain({
				role: "default",
				entries: [globEntry],
				origin: "profile-activation",
				identity: profileName,
				explicitHead: true,
			});
			const { session } = await createAgentSession(commitSessionOptions(manager));
			try {
				await commit;
				expect(session.model?.id).toBe(commitModel);
				expect(session.model?.baseUrl).toContain(NEW);
				expect(hosts.afterHold).not.toContain(OLD);
			} finally {
				await session.dispose();
			}
		});

		test("keeps the enabledModels allow-list for a receipt glob when a provider commit interrupts restore", async () => {
			await seedProviders({ "fixture-commit": OLD });
			const oldModel =
				modelRegistry.find("runtime-provider", "runtime-model") ??
				modelRegistry.getAll().find(model => model.provider === "runtime-provider" && model.id === "runtime-model");
			if (!oldModel) throw new Error("Missing runtime-provider/runtime-model fixture");
			const settings = Settings.isolated({
				"compaction.enabled": false,
				"sessionMemory.mode": "off",
				enabledModels: ["runtime-provider/runtime-model", "fixture-commit/chat-a"],
			});
			const target = await createInterruptedMaterializationTarget({
				settings,
				oldModel,
				oldChain: ["runtime-provider/runtime-model"],
				newChain: ["fixture-commit/chat-*"],
			});
			using hosts = recordHosts(() => ["chat-b", "chat-a"]);
			using _storage = vi.spyOn(settings, "getStorage").mockReturnValue({
				getModelUsageOrder: () => ["fixture-commit/chat-b", "fixture-commit/chat-a"],
				recordModelUsage: () => {},
			} as unknown as NonNullable<ReturnType<Settings["getStorage"]>>);
			const invalidate = modelRegistry.invalidateUnscopedSavedModels.bind(modelRegistry);
			let commit: Promise<void> | undefined;
			using _cleanup = vi
				.spyOn(modelRegistry, "invalidateUnscopedSavedModels")
				.mockImplementation(async (provider, scope) => {
					const removed = await invalidate(provider, scope);
					if (!commit) {
						commit = queueCommit({ "fixture-commit": NEW });
						hosts.held = true;
					}
					return removed;
				});
			const manager = await SessionManager.open(target.file);
			const { session } = await createAgentSession(commitSessionOptions(manager, settings));
			try {
				await commit;
				expect(session.model?.id).toBe("chat-a");
				expect(session.model?.baseUrl).toContain(NEW);
				expect(hosts.afterHold).toContain(NEW);
				expect(hosts.afterHold).not.toContain(OLD);
			} finally {
				await session.dispose();
				await manager.close();
			}
		});

		test("a late extension-restored glob is revalidated against the catalog that selected it", async () => {
			await seedProviders({ "fixture-commit": OLD });
			const oldModel =
				modelRegistry.find("runtime-provider", "runtime-model") ??
				modelRegistry.getAll().find(model => model.provider === "runtime-provider" && model.id === "runtime-model");
			if (!oldModel) throw new Error("Missing runtime-provider/runtime-model fixture");
			const settings = Settings.isolated({
				"compaction.enabled": false,
				"sessionMemory.mode": "off",
				enabledModels: ["runtime-provider/runtime-model", "fixture-commit/chat-a"],
			});
			const target = await createInterruptedMaterializationTarget({
				settings,
				oldModel,
				oldChain: ["runtime-provider/runtime-model"],
				newChain: ["fixture-commit/chat-*"],
			});
			// Initially only the disallowed candidate is discoverable; the extension registers the
			// allowed model after the commit already interrupted the first restore attempt.
			using hosts = recordHosts(() => ["chat-b"]);
			const invalidate = modelRegistry.invalidateUnscopedSavedModels.bind(modelRegistry);
			let commit: Promise<void> | undefined;
			using _cleanup = vi
				.spyOn(modelRegistry, "invalidateUnscopedSavedModels")
				.mockImplementation(async (provider, scope) => {
					const removed = await invalidate(provider, scope);
					if (!commit) {
						commit = queueCommit({ "fixture-commit": NEW });
						hosts.held = true;
					}
					return removed;
				});
			const manager = await SessionManager.open(target.file);
			const { session } = await createAgentSession({
				...commitSessionOptions(manager, settings),
				extensions: [
					api => {
						api.registerProvider("fixture-commit", {
							baseUrl: `https://${NEW}`,
							apiKey: "fixture-key",
							api: "openai-responses",
							models: [
								{
									id: "chat-a",
									name: "Chat A",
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
			try {
				await commit;
				expect(session.model?.provider).toBe("fixture-commit");
				expect(session.model?.id).toBe("chat-a");
				expect(session.model?.baseUrl).toContain(NEW);
				expect(hosts.afterHold).toContain(NEW);
				expect(hosts.afterHold).not.toContain(OLD);
			} finally {
				await session.dispose();
				await manager.close();
			}
		});

		test("an interrupted restore accepts a persisted bare alias resolving to a supported model", async () => {
			const profileName = "fixture-alias-profile";
			const aliasedId = `synthetic/${commitModel}`;
			const aliasEntry = commitModel;
			const profile: ModelProfileDefinition = {
				name: profileName,
				source: "user",
				requiredProviders: [],
				modelMapping: { default: `fixture-commit/${aliasedId}` },
			};
			await seedProviders({ "fixture-commit": OLD });
			const profiles = modelRegistry.getModelProfiles.bind(modelRegistry);
			using _profiles = vi.spyOn(modelRegistry, "getModelProfiles").mockImplementation(() => {
				const next = new Map(profiles());
				next.set(profileName, profile);
				return next;
			});
			using hosts = recordHosts(() => [aliasedId]);
			await modelRegistry.refreshProvider("fixture-commit", "online", commitScope);
			const reserve = modelRegistry.reserveSavedModelRestore.bind(modelRegistry);
			let commit: Promise<void> | undefined;
			using _reserve = vi.spyOn(modelRegistry, "reserveSavedModelRestore").mockImplementation(async scope => {
				const release = await reserve(scope);
				if (!commit) {
					commit = queueCommit({ "fixture-commit": NEW });
					hosts.held = true;
				}
				return release;
			});
			const manager = commitSession(`fixture-commit/${aliasedId}`);
			manager.appendConfiguredModelChain({
				role: "default",
				entries: [aliasEntry],
				origin: "profile-activation",
				identity: profileName,
				explicitHead: true,
			});
			const { session } = await createAgentSession(commitSessionOptions(manager));
			try {
				await commit;
				expect(session.model?.id).toBe(aliasedId);
				expect(session.model?.baseUrl).toContain(NEW);
				expect(hosts.afterHold).not.toContain(OLD);
			} finally {
				await session.dispose();
			}
		});

		test("an interrupted restore still rejects an unlisted model substitution", async () => {
			await seedProviders({ "fixture-commit": OLD });
			using hosts = recordHosts(host => (host === NEW ? ["unlisted-model"] : [commitModel]));
			const invalidate = modelRegistry.invalidateUnscopedSavedModels.bind(modelRegistry);
			let commit: Promise<void> | undefined;
			using _cleanup = vi
				.spyOn(modelRegistry, "invalidateUnscopedSavedModels")
				.mockImplementation(async (provider, scope) => {
					const removed = await invalidate(provider, scope);
					if (!commit) {
						commit = queueCommit({ "fixture-commit": NEW });
						hosts.held = true;
					}
					return removed;
				});
			const error = await startupError(
				commitSessionOptions(
					commitSession(`fixture-commit/${commitModel}`),
					Settings.isolated({ modelRoles: { default: "fixture-commit/unlisted-model" } }),
				),
			);
			expect(error.message).toContain(`Model fixture-commit/${commitModel} is no longer available`);
			expect(commit).toBeDefined();
			await commit;
			expect(hosts.afterHold).not.toContain(OLD);
		});

		test("a fresh session keeps an explicit model across a provider-setup commit", async () => {
			await seedProviders({ "fixture-commit": OLD });
			using _hosts = recordHosts();
			const callerModel: Model = {
				provider: "caller-provider",
				id: "caller-model",
				name: "Caller Model",
				api: "openai-completions",
				baseUrl: "https://caller.example.test/v1",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 128000,
				maxTokens: 4096,
			};
			let commit: Promise<void> | undefined;
			const { session } = await createAgentSession({
				...sharedRegistrySessionOptions(SessionManager.inMemory(tempDir)),
				model: callerModel,
				extensions: [
					() => {
						commit = queueCommit({ "fixture-commit": NEW });
					},
				],
			});
			try {
				expect(commit).toBeDefined();
				await commit;
				expect(session.model?.provider).toBe(callerModel.provider);
				expect(session.model?.id).toBe(callerModel.id);
				expect(session.model?.baseUrl).toBe(callerModel.baseUrl);
			} finally {
				await session.dispose();
			}
		});

		for (const source of ["settings", "profile", "late profile"] as const) {
			for (const sameProvider of [true, false]) {
				const relation = sameProvider ? "same" : "different";
				test(`shared restore rejects a withdrawn ${source} fallback on the ${relation} provider`, async () => {
					const saved = "fixture-commit-a";
					const fallback = sameProvider ? saved : "fixture-commit-b";
					const selector = `${fallback}/${commitModel}`;
					await seedProviders(sameProvider ? { [saved]: OLD } : { [saved]: NEW, [fallback]: OLD });
					let withdrawn = false;
					using hosts = recordHosts(() => (withdrawn ? ["unrelated-model"] : [commitModel]));
					if (source !== "late profile") await modelRegistry.refreshProvider(fallback, "online", commitScope);
					const profileName = "fixture-listing-recovery";
					const profiles = modelRegistry.getModelProfiles.bind(modelRegistry);
					using _profiles = vi.spyOn(modelRegistry, "getModelProfiles").mockImplementation(() => {
						const next = new Map(profiles());
						next.set(profileName, {
							name: profileName,
							source: "user",
							requiredProviders: [],
							modelMapping: { default: selector },
						});
						return next;
					});
					const settings =
						source === "settings"
							? Settings.isolated({ modelRoles: { default: selector } })
							: Settings.isolated({ "modelProfile.default": profileName });
					const withdraw = () => {
						withdrawn = true;
						return modelRegistry.refreshProvider(fallback, "online", commitScope);
					};
					let listing: Promise<void> | undefined;
					const error = await startupError({
						...sharedRegistrySessionOptions(commitSession(`${saved}/missing-model`), settings),
						extensions: [
							async () => {
								// The failed saved-chain retry must not renew the settings selection.
								if (source === "settings") await withdraw();
								if (source === "late profile")
									await modelRegistry.refreshProvider(fallback, "online", commitScope);
							},
						],
						systemPrompt: prompt => {
							if (source !== "settings") listing ??= withdraw();
							return prompt;
						},
					});
					await listing;
					expect(hosts.seen).toEqual([OLD, OLD]);
					expect(error.message).toContain("Model listings changed during saved model startup");
				});
			}
		}

		test.each([
			"published",
			"disposed",
			"already disposed",
			"replaced after recovery",
		])("a fresh registry requires publication after rename (%s)", async outcome => {
			const provider = "fixture-commit";
			await seedProviders({ [provider]: OLD });
			using hosts = recordHosts(() => ["fallback-model"]);
			const modelsPath = path.join(tempDir, "models.yml");
			const staged = path.join(tempDir, "staged.yml");
			const old = await Bun.file(modelsPath).text();
			await Bun.write(staged, old.replace(OLD, NEW));
			const previous = modelRegistry;
			if (outcome === "already disposed") await previous.dispose();
			const commit = reloadAtCommit(previous, outcome === "published" ? undefined : commitScope);
			commit.hold(staged);
			const options = () =>
				commitSessionOptions(
					commitSession(`${provider}/removed`),
					Settings.isolated({ modelRoles: { default: `${provider}/fallback-model` } }),
				);
			try {
				fs.renameSync(staged, modelsPath);
				modelRegistry = new ModelRegistry(authStorage, modelsPath, undefined, { automaticRefresh: false });
				await modelRegistry.refresh("online");
				const error = await startupError(options());
				expect(error.message).toContain("is no longer available after its provider configuration changed");
				expect(hosts.seen).toContain(NEW);
				if (outcome === "disposed" || outcome === "replaced after recovery") await previous.dispose();
			} finally {
				commit.release();
				await commit.reload();
				await previous.dispose();
			}
			if (outcome !== "published") {
				expect(providerReloadPending(modelsPath)).toBe(true);
				// An ordinary shared registry cannot authorize discovery or clear this marker.
				const shared = { ...options(), refreshSavedModelProviders: false };
				expect((await startupError(shared)).message).toContain(
					"is no longer available after its provider configuration changed",
				);
				expect(providerReloadPending(modelsPath)).toBe(true);
				await modelRegistry.dispose();
				modelRegistry = new ModelRegistry(authStorage, modelsPath, undefined, { automaticRefresh: false });
				if (outcome === "disposed") {
					await modelRegistry.refresh("online-if-uncached");
					expect(providerReloadPending(modelsPath)).toBe(false);
				}
			}
			if (outcome === "replaced after recovery") {
				let replaced = false;
				const error = await startupError({
					...options(),
					refreshSavedModelProviders: false,
					modelRegistryStartupMutation: { owner: "cli-root", onAttempt: vi.fn() },
					extensions: [
						() => {
							// Scoped recovery keeps the file-wide marker; replacing the file must still invalidate it.
							if (!providerReloadPending(modelsPath)) throw new Error("Scoped reader retired the shared marker");
							fs.copyFileSync(modelsPath, staged);
							fs.renameSync(staged, modelsPath);
							replaced = true;
						},
					],
				});
				expect(replaced).toBe(true);
				expect(error.message).toContain("is no longer available after its provider configuration changed");
				return;
			}
			const { session } = await createAgentSession({
				...options(),
				refreshSavedModelProviders: false,
				modelRegistryStartupMutation: { owner: "cli-root", onAttempt: vi.fn() },
			});
			try {
				expect(session.model?.id).toBe("fallback-model");
				expect(providerReloadPending(modelsPath)).toBe(outcome === "already disposed");
			} finally {
				await session.dispose();
			}
		});

		test("an offline commit reload keeps the restart guard while configured discovery is incomplete", async () => {
			const provider = "fixture-commit";
			const fallbackProvider = "fixture-fallback";
			await seedProviders({ [provider]: OLD });
			const modelsPath = path.join(tempDir, "models.yml");
			const staged = path.join(tempDir, "staged.yml");
			await Bun.write(
				staged,
				JSON.stringify({
					providers: {
						[provider]: {
							baseUrl: `https://${NEW}`,
							api: "openai-responses",
							discovery: { type: "openai-models-list" },
						},
						[fallbackProvider]: {
							baseUrl: `https://${NEW}/v1`,
							api: "openai-responses",
							auth: "none",
							models: [{ id: "fallback-model", name: "Fallback" }],
						},
					},
				}),
			);
			const commit = reloadAtCommit(modelRegistry, commitScope);
			commit.hold(staged);
			fs.renameSync(staged, modelsPath);
			commit.release();
			await commit.reload();
			expect(providerReloadPending(modelsPath)).toBe(true);

			using _failed = hookFetch(() => new Response(null, { status: 401 }));
			const error = await startupError({
				...commitSessionOptions(
					commitSession(`${provider}/removed`),
					Settings.isolated({ modelRoles: { default: `${fallbackProvider}/fallback-model` } }),
				),
				modelRegistryStartupMutation: { owner: "cli-root", onAttempt: vi.fn() },
			});
			expect(error.message).toContain("is no longer available after its provider configuration changed");
			expect(providerReloadPending(modelsPath)).toBe(true);
		});

		test.each([
			"complete",
			"scoped completion",
			"foreign scope",
			"replaced",
			"other incomplete",
			"enabled peer",
			"disabled peer",
			"disabled",
		])("targeted setup publication only completes the same pending generation (%s)", async mode => {
			const provider = "fixture-commit";
			const scoped = Settings.isolated();
			modelRegistry.setScopedSettings(scoped);
			await seedProviders(
				mode === "other incomplete" || mode === "enabled peer" || mode === "disabled peer"
					? { [provider]: OLD, "fixture-second": "another.example.test" }
					: { [provider]: OLD },
			);
			if (mode === "enabled peer" || mode === "disabled peer")
				scoped.override("disabledProviders", ["fixture-second"]);
			using _hosts = recordHosts(() => ["fallback-model"]);
			const modelsPath = path.join(tempDir, "models.yml");
			const staged = path.join(tempDir, "staged.yml");
			await Bun.write(staged, (await Bun.file(modelsPath).text()).replace(OLD, NEW));
			const setupScope = mode === "complete" ? undefined : commitScope;
			const commit = reloadAtCommit(modelRegistry, setupScope);
			commit.hold(staged);
			fs.renameSync(staged, modelsPath);
			commit.release();
			await commit.reload();
			expect(providerReloadPending(modelsPath)).toBe(true);
			if (mode === "enabled peer") scoped.override("disabledProviders", []);
			if (mode === "replaced") {
				await Bun.write(staged, await Bun.file(modelsPath).text());
				const replacement = markProviderReloadPending(staged);
				fs.renameSync(staged, modelsPath);
				replacement.settled();
			}
			if (mode === "disabled") scoped.override("disabledProviders", [provider]);
			await modelRegistry.refreshProvider(provider, "online", mode === "foreign scope" ? "foreign" : setupScope);
			if (mode === "disabled") expect(_hosts.seen).toEqual([]);
			else expect(modelRegistry.find(provider, "fallback-model")).toBeDefined();
			expect(providerReloadPending(modelsPath)).toBe(mode !== "complete");
			if (mode === "disabled peer") {
				await modelRegistry.refresh("online", commitScope);
				expect(_hosts.seen).not.toContain("another.example.test");
				expect(providerReloadPending(modelsPath)).toBe(true);
				await modelRegistry.dispose();
				modelRegistry = new ModelRegistry(authStorage, modelsPath, undefined, { automaticRefresh: false });
				await modelRegistry.refresh("online");
				expect(_hosts.seen).toContain("another.example.test");
				expect(providerReloadPending(modelsPath)).toBe(false);
				return;
			}
			if (mode !== "complete") return;
			await modelRegistry.dispose();
			modelRegistry = new ModelRegistry(authStorage, modelsPath, undefined, { automaticRefresh: false });
			const { session } = await createAgentSession(
				commitSessionOptions(
					commitSession(`${provider}/removed`),
					Settings.isolated({ modelRoles: { default: `${provider}/fallback-model` } }),
				),
			);
			try {
				expect(session.model?.id).toBe("fallback-model");
			} finally {
				await session.dispose();
			}
		});

		test("a verified winner retires the setup marker and reports a complete listing", async () => {
			const provider = "fixture-commit";
			await seedProviders({ [provider]: OLD });
			const modelsPath = path.join(tempDir, "models.yml");
			const staged = path.join(tempDir, "staged.yml");
			await Bun.write(staged, (await Bun.file(modelsPath).text()).replace(OLD, NEW));
			const commit = reloadAtCommit(modelRegistry);
			commit.hold(staged);
			fs.renameSync(staged, modelsPath);
			commit.release();
			await commit.reload();
			expect(providerReloadPending(modelsPath)).toBe(true);

			const started = Promise.withResolvers<void>();
			const releaseLate = Promise.withResolvers<Response>();
			let requests = 0;
			using _fetch = hookFetch(() => {
				requests += 1;
				if (requests === 1) {
					started.resolve();
					return releaseLate.promise;
				}
				return Response.json({ data: [{ id: "winner-model" }] });
			});
			const winnerRegistry = new ModelRegistry(authStorage, modelsPath, undefined, { automaticRefresh: false });
			try {
				const lateRefresh = modelRegistry.refreshProvider(provider, "online");
				await started.promise;
				await winnerRegistry.refreshProvider(provider, "online");
				releaseLate.resolve(Response.json({ data: [{ id: "late-model" }] }));
				await lateRefresh;
			} finally {
				releaseLate.resolve(Response.json({ data: [] }));
				await winnerRegistry.dispose();
			}
			expect(providerReloadPending(modelsPath)).toBe(false);
			expect(modelRegistry.getProviderDiscoveryState(provider)).toMatchObject({ status: "ok", stale: false });
			expect(modelRegistry.find(provider, "winner-model", commitScope)?.id).toBe("winner-model");
		});

		test("CLI recovery resolves its scope while retaining the file-wide commit marker", async () => {
			const provider = "fixture-commit";
			await seedProviders({ [provider]: OLD });
			using _hosts = recordHosts(() => ["fallback-model"]);
			const modelsPath = path.join(tempDir, "models.yml");
			const staged = path.join(tempDir, "staged.yml");
			await Bun.write(staged, (await Bun.file(modelsPath).text()).replace(OLD, NEW));
			const commit = reloadAtCommit(modelRegistry, commitScope);
			commit.hold(staged);
			fs.renameSync(staged, modelsPath);
			commit.release();
			await commit.reload();
			await Bun.sleep(0);
			expect(providerReloadPending(modelsPath)).toBe(true);

			const { session } = await createAgentSession({
				...commitSessionOptions(
					commitSession(`${provider}/removed`),
					Settings.isolated({ modelRoles: { default: `${provider}/fallback-model` } }),
				),
				refreshSavedModelProviders: false,
				modelRegistryStartupMutation: { owner: "cli-root", onAttempt: vi.fn() },
			});
			try {
				expect(session.model?.id).toBe("fallback-model");
				expect(session.model?.baseUrl).toContain(NEW);
				expect(providerReloadPending(modelsPath)).toBe(true);
			} finally {
				await session.dispose();
			}
		});

		test.each([
			"injected",
			"unqualified",
			"empty provider",
		])("pending recovery respects %s discovery scope", async mode => {
			await seedProviders({ "fixture-commit": OLD });
			using _hosts = recordHosts(() => ["fallback-model"]);
			const file = path.join(tempDir, "models.yml");
			const staged = path.join(tempDir, "staged.yml");
			fs.copyFileSync(file, staged);
			markProviderReloadPending(staged).settled();
			fs.renameSync(staged, file);
			using refresh = vi.spyOn(modelRegistry, "refresh");
			const options = commitSessionOptions(
				commitSession("fixture-commit/removed"),
				Settings.isolated({ modelRoles: { default: "fixture-commit/fallback-model" } }),
			);
			const result = await createAgentSession({
				...options,
				...(mode === "injected"
					? {}
					: {
							modelRegistryStartupMutation: { owner: "cli-root" as const, onAttempt: vi.fn() },
							credentialSelector: {
								provider: mode === "empty provider" ? "" : undefined,
								selector: { kind: "id" as const, value: "1" },
								raw: "id:1",
							},
						}),
			}).catch((error: unknown) => {
				if (!(error instanceof Error)) throw error;
				return error;
			});
			if (!(result instanceof Error)) await result.session.dispose();
			expect(refresh).not.toHaveBeenCalled();
			expect(providerReloadPending(file)).toBe(true);
		});

		test("a resolved preferred OAuth account cannot authorize full recovery", async () => {
			const provider = "fixture-commit";
			await seedProviders({ [provider]: OLD });
			await authStorage.set(provider, [
				{
					type: "oauth",
					access: "fixture-access",
					refresh: "fixture-refresh",
					expires: Date.now() + 60_000,
					email: "preferred@example.test",
				},
			]);
			const row = authStorage.exportSnapshot().credentials.find(entry => entry.provider === provider)!;
			const selector = { kind: "id" as const, value: String(row.id) };
			expect(authStorage.resolveRuntimePreferredCredentialSelectorProvider(selector)).toBe(provider);
			using _hosts = recordHosts(() => ["fallback-model"]);
			const file = path.join(tempDir, "models.yml");
			markProviderReloadPending(file).settled();
			using refresh = vi.spyOn(modelRegistry, "refresh");
			const { session } = await createAgentSession({
				...commitSessionOptions(
					commitSession(`${provider}/removed`),
					Settings.isolated({ modelRoles: { default: `${provider}/fallback-model` } }),
				),
				modelRegistryStartupMutation: { owner: "cli-root", onAttempt: vi.fn() },
				preferredCredentialSelector: { selector, raw: `id:${row.id}` },
			});
			try {
				expect(session.model).toBeUndefined();
			} finally {
				await session.dispose();
			}
			expect(refresh).not.toHaveBeenCalled();
			expect(providerReloadPending(file)).toBe(true);
		});

		test("missing built-in credentials cannot prove a dynamic model was withdrawn", async () => {
			const file = path.join(tempDir, "models.yml");
			await Bun.write(file, JSON.stringify({ providers: { openai: { baseUrl: `https://${NEW}/v1` } } }));
			markProviderReloadPending(file).settled();
			using _hosts = recordHosts();
			await modelRegistry.refresh("online-if-uncached", commitScope);
			expect(providerReloadPending(file)).toBe(true);
		});

		test.each([
			"unrelated",
			"background",
			"gateway/live",
			"gate*/live",
			"vendor/live-*",
			"vendor/live:extended",
			"pi/default",
			"unauthorized",
		])("static gateway recovery with %s optional discovery", async mode => {
			const file = path.join(tempDir, "models.yml");
			await Bun.write(
				file,
				JSON.stringify({
					providers: {
						gateway: {
							baseUrl: `https://${NEW}/v1`,
							api: "openai-responses",
							auth: "none",
							models: [{ id: "static", name: "Static" }],
						},
					},
				}),
			);
			markProviderReloadPending(file).settled();
			const hosts = new Set<string>();
			using _failed = hookFetch(input => {
				hosts.add(new URL(input instanceof Request ? input.url : String(input)).hostname);
				return new Response(null, { status: mode === "unauthorized" ? 401 : 404 });
			});
			if (mode === "unrelated") {
				const error = await startupError({
					...commitSessionOptions(
						commitSession("other/removed"),
						Settings.isolated({ modelRoles: { default: "gateway/static" } }),
					),
					modelRegistryStartupMutation: { owner: "cli-root", onAttempt: vi.fn() },
				});
				expect(error.message).toContain("is no longer available after its provider configuration changed");
			} else if (mode === "pi/default") {
				const settings = Settings.isolated({ modelRoles: { default: "other/removed" } });
				const refresh = modelRegistry.refresh.bind(modelRegistry);
				const recovered = vi.fn();
				using _refresh = vi
					.spyOn(modelRegistry, "refresh")
					.mockImplementation((strategy, id, after, signal, options) => {
						if (!options?.onRecovered) return refresh(strategy, id, after, signal, options);
						settings.override("modelRoles", { default: "gateway/live" });
						return refresh(strategy, id, after, signal, {
							...options,
							onRecovered: current => {
								recovered();
								options.onRecovered?.(current);
							},
						});
					});
				const { session } = await createAgentSession({
					...commitSessionOptions(commitSession(mode), settings),
					modelRegistryStartupMutation: { owner: "cli-root", onAttempt: vi.fn() },
				});
				try {
					expect(settings.getModelRole("default")).toBe("gateway/live");
					expect(recovered).not.toHaveBeenCalled();
					expect(session.model).toBeUndefined();
				} finally {
					await session.dispose();
				}
			} else if (mode.includes("/")) {
				const error = await startupError({
					...commitSessionOptions(
						commitSession(mode),
						Settings.isolated({
							modelRoles: { default: "gateway/static" },
						}),
					),
					modelRegistryStartupMutation: { owner: "cli-root", onAttempt: vi.fn() },
				});
				expect(error.message).toContain("is no longer available after its provider configuration changed");
			} else await modelRegistry.refresh("online-if-uncached", commitScope);
			expect(hosts.has(NEW)).toBe(true);
			expect(modelRegistry.find("gateway", "static", commitScope)?.id).toBe("static");
			expect(providerReloadPending(file)).toBe(true);
		});

		test("failed discovery cannot retire an interrupted provider generation", async () => {
			await seedProviders({ "fixture-commit": OLD });
			const file = path.join(tempDir, "models.yml");
			const staged = path.join(tempDir, "staged.yml");
			await Bun.write(staged, (await Bun.file(file).text()).replace(OLD, NEW));
			markProviderReloadPending(staged).settled();
			fs.renameSync(staged, file);
			using _failed = hookFetch(() => new Response(null, { status: 401 }));
			await modelRegistry.refresh("online-if-uncached", commitScope);
			expect(providerReloadPending(file)).toBe(true);
		});

		test("an overridden built-in endpoint cannot confirm recovery after a 401", async () => {
			const file = path.join(tempDir, "models.yml");
			const staged = path.join(tempDir, "staged.yml");
			await authStorage.set("openai", [{ type: "api_key", key: "fixture-key", origin: `https://${NEW}` }]);
			await Bun.write(staged, JSON.stringify({ providers: { openai: { baseUrl: `https://${NEW}/v1` } } }));
			markProviderReloadPending(staged).settled();
			fs.renameSync(staged, file);
			const hosts = new Set<string>();
			using _failed = hookFetch(input => {
				hosts.add(new URL(input instanceof Request ? input.url : String(input)).hostname);
				return new Response(null, { status: 401 });
			});
			const onRecovered = vi.fn();
			await modelRegistry.refresh("online-if-uncached", commitScope, undefined, undefined, { onRecovered });
			expect(hosts.has(NEW)).toBe(true);
			expect(onRecovered).not.toHaveBeenCalled();
			expect(providerReloadPending(file)).toBe(true);
		});

		test("a registry opened through a directory alias cannot retire a local pending publication", async () => {
			await seedProviders({ "fixture-commit": OLD });
			using _hosts = recordHosts();
			const file = path.join(tempDir, "models.yml");
			const alias = path.join(tempDir, "alias");
			fs.symlinkSync(tempDir, alias, process.platform === "win32" ? "junction" : "dir");
			const staged = path.join(tempDir, "staged.yml");
			fs.copyFileSync(file, staged);
			const marker = markProviderReloadPending(staged);
			fs.renameSync(staged, file);
			const peer = new ModelRegistry(authStorage, path.join(alias, "models.yml"), undefined, {
				automaticRefresh: false,
			});
			try {
				await peer.refresh("online", commitScope);
				expect(providerReloadPending(file)).toBe(true);
			} finally {
				marker.settled();
				await peer.dispose();
			}
		});

		test("an unpublished registry snapshot cannot confirm a later provider file", async () => {
			await seedProviders({ "fixture-commit": OLD });
			using _hosts = recordHosts();
			const file = path.join(tempDir, "models.yml");
			const text = await Bun.file(file).text();
			const candidate = await modelRegistry.stageModelsConfigReload({ path: file, text, identity: "before-setup" });
			try {
				expect(candidate.valid).toBe(true);
				const staged = path.join(tempDir, "staged.yml");
				await Bun.write(staged, text.replace(OLD, NEW));
				markProviderReloadPending(staged).settled();
				fs.renameSync(staged, file);
				await candidate.registry.refresh("online", commitScope);
			} finally {
				candidate.rollback();
			}
			expect(providerReloadPending(file)).toBe(true);
			await modelRegistry.refresh("online");
			expect(providerReloadPending(file)).toBe(false);
		});

		test.each([
			"file",
			"marker",
		])("recovery skips a busy setup and never retires a replacement %s", async replacement => {
			await seedProviders({ "fixture-commit": OLD });
			const file = path.join(tempDir, "models.yml");
			const staged = path.join(tempDir, "staged.yml");
			const stage = () => {
				fs.copyFileSync(file, staged);
				markProviderReloadPending(staged).settled();
				fs.renameSync(staged, file);
			};
			stage();
			let replace = false;
			using _hosts = recordHosts(() => {
				if (replace) {
					replace = false;
					if (replacement === "file") stage();
					else {
						const marker = path.join(
							tempDir,
							fs.readdirSync(tempDir).find(name => name.startsWith(".gjc-provider-reload-"))!,
						);
						fs.renameSync(marker, `${marker}.previous`);
						fs.mkdirSync(marker);
					}
				}
				return [commitModel];
			});
			await withFileLock(file, async () => {
				await modelRegistry.refresh("online", commitScope);
				expect(providerReloadPending(file)).toBe(true);
			});
			await modelRegistry.refresh("offline", commitScope);
			expect(providerReloadPending(file)).toBe(true);
			replace = true;
			const onRecovered = vi.fn();
			await modelRegistry.refresh("online", commitScope, undefined, undefined, { onRecovered });
			expect(onRecovered).not.toHaveBeenCalled();
			expect(replace).toBe(false);
			expect(providerReloadPending(file)).toBe(true);
			await modelRegistry.refresh("online");
			expect(providerReloadPending(file)).toBe(false);
		});

		for (const shared of [false, true])
			test.each([
				"stable",
				"writer active",
				"pending",
				"published",
			])(`unrelated profile fallback after the marker snapshot (shared=${shared}, external swap=%s)`, async mode => {
				const swap = mode === "pending" || mode === "published";
				const primary = "fixture-review";
				const fallback = "fixture-fallback-review";
				const kept = "kept.commit.example.test";
				await seedProviders({ [primary]: OLD, [fallback]: kept });
				using _hosts = recordHosts(host =>
					host === OLD ? ["other-model"] : host === NEW ? ["saved-model"] : [commitModel],
				);
				for (const provider of [primary, fallback])
					await modelRegistry.refreshProvider(provider, "online", commitScope);
				expect(await modelRegistry.hasCurrentProviderListingEvidence(primary, commitScope)).toBe(true);
				expect(modelRegistry.find(primary, "saved-model", commitScope)).toBeUndefined();
				const candidate = modelRegistry.find(fallback, commitModel, commitScope)!;
				expect(await modelRegistry.hasCurrentModelListingEvidence(candidate, commitScope)).toBe(true);

				const profileName = "fixture-unrelated-profile";
				const profiles = modelRegistry.getModelProfiles.bind(modelRegistry);
				using _profiles = vi.spyOn(modelRegistry, "getModelProfiles").mockImplementation(() => {
					const next = new Map(profiles());
					next.set(profileName, {
						name: profileName,
						source: "user",
						requiredProviders: [],
						modelMapping: { default: `${fallback}/${commitModel}` },
					});
					return next;
				});
				const file = path.join(tempDir, "models.yml");
				expect(providerReloadPending(file)).toBe(false);
				const generation = modelRegistry.savedModelCommitGeneration;
				const sessionOptions = shared ? sharedRegistrySessionOptions : commitSessionOptions;
				let prompted = false;
				const options: Parameters<typeof createAgentSession>[0] = {
					...sessionOptions(
						commitSession(`${primary}/saved-model`),
						Settings.isolated({ "modelProfile.default": profileName }),
					),
					systemPrompt: prompt => {
						if (swap && !prompted) {
							// A separate setup process publishes without entering this registry's commit queue.
							const staged = path.join(tempDir, "staged.yml");
							fs.writeFileSync(staged, fs.readFileSync(file, "utf8").replace(OLD, NEW));
							const marker = markProviderReloadPending(staged);
							fs.renameSync(staged, file);
							if (mode === "published") marker.publish();
							marker.settled();
						}
						prompted = true;
						return prompt;
					},
				};
				if (mode === "writer active") {
					const error = await withFileLock(file, () => startupError(options));
					expect(error).toBeInstanceOf(ModelSettingsLockedError);
					expect(error.message).toBe("Model settings are being saved; try again in a moment.");
				} else if (swap) {
					const error = await startupError(options);
					expect(error.message).toMatch(/provider configuration changed/);
				} else {
					const { session } = await createAgentSession(options);
					try {
						expect(session.model).toMatchObject({ provider: fallback, id: commitModel });
					} finally {
						await session.dispose();
					}
				}
				expect(prompted).toBe(true);
				expect(providerReloadPending(file)).toBe(mode === "pending");
				expect(modelRegistry.savedModelCommitGeneration).toBe(generation);
			});

		test.each([
			"fixture-review/missing-model",
			"vendor/missing-model:route",
			"FIXTURE-REVIEW/missing-model",
			"missing-alias",
		])("a markerless unrelated fallback requires a current listing from the changed endpoint (%s)", async selector => {
			const savedProvider = "fixture-review";
			const fallbackProvider = "fixture-fallback-review";
			await seedProviders({ [savedProvider]: OLD, [fallbackProvider]: OLD });
			using _fallbackListing = hookFetch(() => Response.json({ data: [{ id: "fallback-model" }] }));
			await modelRegistry.refreshProvider(fallbackProvider, "online", commitScope);
			expect(modelRegistry.find(fallbackProvider, "fallback-model", commitScope)?.id).toBe("fallback-model");

			// A base-version writer replaced the endpoint without a restart marker.
			writeProviders({ [savedProvider]: NEW, [fallbackProvider]: OLD });
			await modelRegistry.refresh("offline", commitScope);
			using _failed = hookFetch(() => new Response(null, { status: 404 }));
			const profileName = "fixture-unrelated-profile";
			const profiles = modelRegistry.getModelProfiles.bind(modelRegistry);
			using _profiles = vi.spyOn(modelRegistry, "getModelProfiles").mockImplementation(() => {
				const next = new Map(profiles());
				next.set(profileName, {
					name: profileName,
					source: "user",
					requiredProviders: [],
					modelMapping: { default: `${fallbackProvider}/fallback-model` },
				});
				return next;
			});
			const saved = commitSession(`${savedProvider}/missing-model`);
			saved.appendConfiguredModelChain({
				role: "default",
				entries: [selector],
				origin: "model_selection",
				explicitHead: true,
			});
			const error = await startupError({
				...commitSessionOptions(saved, Settings.isolated({ "modelProfile.default": profileName })),
			});
			expect(error.message).toContain("is no longer available after its provider configuration changed");
		});

		for (const shared of [false, true])
			test.each([
				false,
				true,
			])(`markerless recovery opens without a removed concrete provider (shared=${shared}, chain=%s)`, async chain => {
				const removed = "fixture-removed";
				const fallback = "fixture-fallback";
				await seedProviders({ [removed]: OLD, [fallback]: NEW }, { pin: chain, keyless: false });
				const first = `${removed}/${commitModel}`;
				const saved = chain ? commitSession(first, `${removed}/second`) : commitSession(first);
				writeProviders({ [fallback]: NEW });
				await modelRegistry.refresh("offline", commitScope);
				using hosts = recordHosts();
				await modelRegistry.refreshProvider(fallback, "online", commitScope);
				expect(modelRegistry.getConfiguredProviderIds()).not.toContain(removed);
				const settings = Settings.isolated({
					"memory.backend": "local",
					modelRoles: {
						default: chain ? `${fallback}/${commitModel}` : [`${fallback}/${commitModel}`, `${fallback}/second`],
					},
				});
				using memoryStart = vi.spyOn(localBackend, "start").mockImplementation(() => {});
				const options = shared
					? sharedRegistrySessionOptions(saved, settings)
					: commitSessionOptions(saved, settings);
				const { session, modelFallbackMessage, startDeferredMemoryBackend } = await createAgentSession({
					...options,
					deferMemoryBackendStartup: shared,
				});
				try {
					await startDeferredMemoryBackend?.();
					expect(memoryStart).not.toHaveBeenCalled();
					expect(session.model).toBeUndefined();
					expect(modelFallbackMessage).toContain(first);
					expect(modelFallbackMessage).toContain("Select a model");
					const mock = createMockModel({ handler: { content: ["done"] } });
					session.agent.streamFn = mock.stream;
					hosts.held = true;
					await expect(session.prompt("Not yet")).rejects.toMatchObject({
						code: "model_not_selected",
						admitted: false,
					});
					expect(mock.calls).toHaveLength(0);
					expect(hosts.afterHold).toEqual([]);
					await session.setModel(modelRegistry.find(fallback, commitModel, commitScope)!);
					if (shared) {
						await startDeferredMemoryBackend?.();
						expect(memoryStart).toHaveBeenCalledTimes(1);
					}
					await session.prompt("Ready");
					expect(mock.calls).toHaveLength(1);
				} finally {
					await session.dispose();
				}
			});

		test("disabling a built-in provider is not removal of its registration", async () => {
			const fallback = "fixture-fallback";
			await seedProviders({ [fallback]: NEW });
			using _hosts = recordHosts();
			await modelRegistry.refreshProvider(fallback, "online", commitScope);
			const settings = Settings.isolated({
				disabledProviders: ["openai"],
				modelRoles: { default: `${fallback}/${commitModel}` },
			});
			modelRegistry.setScopedSettings(settings);
			expect(modelRegistry.getRefreshableProviders()).not.toContain("openai");
			const error = await startupError(
				sharedRegistrySessionOptions(commitSession("openai/missing-model"), settings),
			);
			expect(error.message).toContain("is no longer available after its provider configuration changed");
		});

		test.each([
			false,
			true,
		])("a removed provider permits the saved successor but not an unrelated default (available=%s)", async available => {
			const removed = "fixture-removed";
			const next = "fixture-next";
			const fallback = "fixture-unrelated";
			await seedProviders({ [removed]: OLD, [next]: NEW, [fallback]: OLD });
			const saved = commitSession(`${removed}/first`, `${next}/${available ? commitModel : "missing"}`);
			writeProviders({ [next]: NEW, [fallback]: OLD });
			await modelRegistry.refresh("offline", commitScope);
			using _hosts = recordHosts();
			for (const provider of [next, fallback]) await modelRegistry.refreshProvider(provider, "online", commitScope);
			const options = sharedRegistrySessionOptions(
				saved,
				Settings.isolated({ modelRoles: { default: `${fallback}/${commitModel}` } }),
			);
			const { session, modelFallbackMessage } = await createAgentSession(options);
			try {
				if (available) expect(session.model).toMatchObject({ provider: next, id: commitModel });
				else {
					expect(session.model).toBeUndefined();
					expect(modelFallbackMessage).toContain(`${removed}/first`);
				}
			} finally {
				await session.dispose();
			}
		});

		test.each([false, true])("markerless recovery checks the later saved provider (listed=%s)", async listed => {
			const first = "fixture-first";
			const second = "fixture-second";
			const fallback = "fixture-third";
			await seedProviders({ [first]: OLD, [second]: OLD, [fallback]: OLD });
			writeProviders({ [first]: OLD, [second]: NEW, [fallback]: OLD });
			await modelRegistry.refresh("offline", commitScope);
			using _listing = hookFetch(input => {
				const url = new URL(input instanceof Request ? input.url : String(input));
				if (!listed && url.hostname === NEW) return new Response(null, { status: 404 });
				return Response.json({ data: [{ id: commitModel }] });
			});
			for (const provider of [first, second, fallback])
				await modelRegistry.refreshProvider(provider, "online", commitScope);
			expect(await modelRegistry.hasCurrentProviderListingEvidence(first, commitScope)).toBe(true);
			expect(await modelRegistry.hasCurrentProviderListingEvidence(second, commitScope)).toBe(listed);
			const options = sharedRegistrySessionOptions(
				commitSession(`${first}/removed`, `${second}/missing`),
				Settings.isolated({ modelRoles: { default: `${fallback}/${commitModel}` } }),
			);
			if (!listed) {
				const error = await startupError(options);
				expect(error.message).toContain("is no longer available after its provider configuration changed");
				return;
			}
			const { session } = await createAgentSession(options);
			try {
				expect(session.model).toMatchObject({ provider: fallback, id: commitModel });
			} finally {
				await session.dispose();
			}
		});

		test("a settings fallback taken while the saved id is missing is rebound after a commit", async () => {
			await seedProviders({ "fixture-commit": OLD });
			using hosts = recordHosts(() => ["fallback-model"]);
			let commit: Promise<void> | undefined;
			const { session } = await createAgentSession({
				...commitSessionOptions(
					commitSession("fixture-commit/missing-model"),
					Settings.isolated({ modelRoles: { default: "fixture-commit/fallback-model" } }),
				),
				extensions: [
					() => {
						commit = queueCommit({ "fixture-commit": NEW });
						hosts.held = true;
					},
				],
			});
			try {
				expect(commit).toBeDefined();
				expect(hosts.seen[0]).toBe(OLD);
				expect(hosts.afterHold).not.toContain(OLD);
				expect(session.model?.id).toBe("fallback-model");
				expect(session.model?.baseUrl).toContain(NEW);
			} finally {
				await session.dispose();
			}
		});

		test("a preset recovery taken while the saved id is missing is rebound after a commit", async () => {
			const profileName = "fixture-preset-recovery-profile";
			const profile: ModelProfileDefinition = {
				name: profileName,
				source: "user",
				requiredProviders: [],
				modelMapping: { default: `fixture-commit/${commitModel}` },
			};
			await seedProviders({ "fixture-commit": OLD });
			using hosts = recordHosts();
			const profiles = modelRegistry.getModelProfiles.bind(modelRegistry);
			using _profiles = vi.spyOn(modelRegistry, "getModelProfiles").mockImplementation(() => {
				const next = new Map(profiles());
				next.set(profileName, profile);
				return next;
			});
			let commit: Promise<void> | undefined;
			const { session } = await createAgentSession({
				...commitSessionOptions(
					commitSession("fixture-commit/missing-model"),
					Settings.isolated({ "modelProfile.default": profileName }),
				),
				extensions: [
					async () => {
						commit = queueCommit({ "fixture-commit": NEW });
						hosts.held = true;
						await commit;
						// The committed endpoint's listing repopulates the catalog the profile recovery reads.
						await modelRegistry.refreshProvider("fixture-commit", "online", commitScope);
					},
				],
			});
			try {
				expect(commit).toBeDefined();
				expect(hosts.seen[0]).toBe(OLD);
				expect(hosts.afterHold).not.toContain(OLD);
				expect(session.model?.id).toBe(commitModel);
				expect(session.model?.baseUrl).toContain(NEW);
			} finally {
				await session.dispose();
			}
		});

		test("a late recovery keeps failing when the same provider/id changes API across a commit", async () => {
			const profileName = "fixture-late-recovery-api-change-profile";
			await seedProviders({ "fixture-commit": OLD });
			using hosts = recordHosts(() => [commitModel]);
			const profiles = modelRegistry.getModelProfiles.bind(modelRegistry);
			using _profiles = vi.spyOn(modelRegistry, "getModelProfiles").mockImplementation(() => {
				const next = new Map(profiles());
				next.set(profileName, {
					name: profileName,
					source: "user",
					requiredProviders: [],
					modelMapping: { default: `fixture-commit/${commitModel}` },
				});
				return next;
			});
			let commit: Promise<void> | undefined;
			const error = await startupError({
				...commitSessionOptions(
					commitSession("fixture-commit/missing-model"),
					Settings.isolated({ "modelProfile.default": profileName }),
				),
				extensions: [
					async () => {
						commit = queueCommit({ "fixture-commit": NEW }, false, "openai-completions");
						hosts.held = true;
						await commit;
						await modelRegistry.refreshProvider("fixture-commit", "online", commitScope);
					},
				],
			});
			expect(commit).toBeDefined();
			await commit;
			expect(error.message).toContain(`Model fixture-commit/${commitModel} is no longer available`);
			expect(hosts.afterHold).not.toContain(OLD);
		});

		test("API drift errors sanitize provider-supplied model ids with terminal controls", async () => {
			const profileName = "fixture-late-recovery-api-control-profile";
			const control = String.fromCodePoint(0x202e); // Right-to-left override in an advertised identifier.
			const controlModel = `commit-${control}${commitModel}`;
			using hosts = recordHosts(() => [controlModel]);
			await seedProviders({ "fixture-commit": OLD });
			await modelRegistry.refreshProvider("fixture-commit", "online", commitScope);
			expect(
				modelRegistry
					.getAvailable(commitScope)
					.filter(m => m.provider === "fixture-commit")
					.map(m => m.id),
			).toContain(controlModel);
			const profiles = modelRegistry.getModelProfiles.bind(modelRegistry);
			using _profiles = vi.spyOn(modelRegistry, "getModelProfiles").mockImplementation(() => {
				const next = new Map(profiles());
				next.set(profileName, {
					name: profileName,
					source: "user",
					requiredProviders: [],
					modelMapping: { default: `fixture-commit/${controlModel}` },
				});
				return next;
			});
			let commit: Promise<void> | undefined;
			const error = await startupError({
				...commitSessionOptions(
					commitSession("fixture-commit/missing-model"),
					Settings.isolated({ "modelProfile.default": profileName }),
				),
				extensions: [
					async () => {
						commit = queueCommit({ "fixture-commit": NEW }, false, "openai-completions");
						hosts.held = true;
						await commit;
						await modelRegistry.refreshProvider("fixture-commit", "online", commitScope);
					},
				],
			});
			expect(commit).toBeDefined();
			await commit;
			expect(error.message).not.toContain(control);
			expect(error.message).toContain(`Model fixture-commit/commit-${commitModel} is no longer available`);
		});

		test("a late recovery that swaps in a different fallback after a commit fails closed", async () => {
			const profileName = "fixture-late-recovery-swap-profile";
			let mappedModel = commitModel;
			using hosts = recordHosts(host => (host === NEW ? ["other-model"] : [commitModel]));
			// Provisional recovery needs the pre-commit catalog before extension loading starts.
			await seedProviders({ "fixture-commit": OLD });
			await modelRegistry.refreshProvider("fixture-commit", "online", commitScope);
			const profiles = modelRegistry.getModelProfiles.bind(modelRegistry);
			using _profiles = vi.spyOn(modelRegistry, "getModelProfiles").mockImplementation(() => {
				const next = new Map(profiles());
				next.set(profileName, {
					name: profileName,
					source: "user",
					requiredProviders: [],
					modelMapping: { default: `fixture-commit/${mappedModel}` },
				});
				return next;
			});
			let commit: Promise<void> | undefined;
			const error = await startupError({
				...buildSessionOptions(undefined, commitSession("fixture-commit/missing-model")),
				credentialSessionId: commitScope,
				settings: Settings.isolated({ "modelProfile.default": profileName }),
				extensions: [
					async () => {
						// Provisional recovery selected the preset's pre-commit model; the commit then moves
						// the durable preset onto an unrelated id.
						commit = queueCommit({ "fixture-commit": NEW });
						hosts.held = true;
						await commit;
						mappedModel = "other-model";
						await modelRegistry.refreshProvider("fixture-commit", "online", commitScope);
					},
				],
			});
			expect(commit).toBeDefined();
			await commit;
			expect(error.message).toContain("Model fixture-commit/missing-model is no longer available");
			expect(hosts.afterHold).not.toContain(OLD);
		});

		test("a late recovery without a provisional recovery selects the newly discovered fallback", async () => {
			const profileName = "fixture-late-recovery-no-provisional-profile";
			let discovered = false;
			using hosts = recordHosts(() => (discovered ? [commitModel] : []));
			// Provisional recovery finds no model before extension loading starts.
			await seedProviders({ "fixture-commit": OLD });
			const profiles = modelRegistry.getModelProfiles.bind(modelRegistry);
			using _profiles = vi.spyOn(modelRegistry, "getModelProfiles").mockImplementation(() => {
				const next = new Map(profiles());
				next.set(profileName, {
					name: profileName,
					source: "user",
					requiredProviders: [],
					modelMapping: { default: `fixture-commit/${commitModel}` },
				});
				return next;
			});
			const { session } = await createAgentSession({
				...commitSessionOptions(
					commitSession("fixture-commit/missing-model"),
					Settings.isolated({ "modelProfile.default": profileName }),
				),
				extensions: [
					async () => {
						discovered = true;
						await modelRegistry.refreshProvider("fixture-commit", "online", commitScope);
					},
				],
			});
			try {
				expect(hosts.seen[0]).toBe(OLD);
				expect(session.model?.id).toBe(commitModel);
				expect(session.model?.baseUrl).toContain(OLD);
			} finally {
				await session.dispose();
			}
		});

		test("an unreserved restore rejects a late recovery swap after a commit during provisional recovery", async () => {
			const profileName = "fixture-unreserved-late-recovery-swap-profile";
			let mappedModel = commitModel;
			using hosts = recordHosts(host => (host === NEW ? ["other-model"] : [commitModel]));
			await seedProviders({ "fixture-commit": OLD });
			await modelRegistry.refreshProvider("fixture-commit", "online", commitScope);
			const profiles = modelRegistry.getModelProfiles.bind(modelRegistry);
			let profileReads = 0;
			using _profiles = vi.spyOn(modelRegistry, "getModelProfiles").mockImplementation(() => {
				profileReads++;
				const next = new Map(profiles());
				next.set(profileName, {
					name: profileName,
					source: "user",
					requiredProviders: [],
					modelMapping: { default: `fixture-commit/${mappedModel}` },
				});
				return next;
			});
			let commit: Promise<void> | undefined;
			const getAvailable = modelRegistry.getAvailable.bind(modelRegistry);
			using _available = vi.spyOn(modelRegistry, "getAvailable").mockImplementation((...args) => {
				const models = getAvailable(...args);
				// Profile reads: (1) persisted-profile discovery, (2) inherited-profile checks, and
				// (3) provisional profile recovery, whose `availableModels` snapshot is this call.
				// Queue the commit while that initial recovery is suspended on its async preflight.
				if (profileReads >= 3 && !commit) {
					commit = queueCommit({ "fixture-commit": NEW });
					hosts.held = true;
				}
				return models;
			});
			const error = await startupError({
				...sharedRegistrySessionOptions(
					commitSession("fixture-commit/missing-model"),
					Settings.isolated({ "modelProfile.default": profileName }),
				),
				extensions: [
					async () => {
						expect(commit).toBeDefined();
						await commit;
						mappedModel = "other-model";
						await modelRegistry.refreshProvider("fixture-commit", "online", commitScope);
					},
				],
			});
			expect(commit).toBeDefined();
			await commit;
			expect(error.message).toContain("Model fixture-commit/missing-model is no longer available");
			expect(hosts.afterHold).not.toContain(OLD);
		});

		test("an unreserved restore exact-rebinds a provisional recovery after a commit during its preflight", async () => {
			const profileName = "fixture-unreserved-late-recovery-rebind-profile";
			using hosts = recordHosts();
			await seedProviders({ "fixture-commit": OLD });
			await modelRegistry.refreshProvider("fixture-commit", "online", commitScope);
			const profiles = modelRegistry.getModelProfiles.bind(modelRegistry);
			let profileReads = 0;
			using _profiles = vi.spyOn(modelRegistry, "getModelProfiles").mockImplementation(() => {
				profileReads++;
				const next = new Map(profiles());
				next.set(profileName, {
					name: profileName,
					source: "user",
					requiredProviders: [],
					modelMapping: { default: `fixture-commit/${commitModel}` },
				});
				return next;
			});
			let commit: Promise<void> | undefined;
			let oldModel: Model | undefined;
			let serveStaleLateCatalog = false;
			let staleCatalogCalls = 0;
			const getAvailable = modelRegistry.getAvailable.bind(modelRegistry);
			using _available = vi.spyOn(modelRegistry, "getAvailable").mockImplementation((...args) => {
				// Late restore (saved-chain lookup and profile recovery snapshot) still reads the pre-commit
				// cached row; the final exact-rebind then reads the committed catalog.
				if (serveStaleLateCatalog && staleCatalogCalls < 2) {
					staleCatalogCalls++;
					return oldModel ? [oldModel] : [];
				}
				const models = getAvailable(...args);
				// Profile reads: (1) persisted-profile discovery, (2) inherited-profile checks, and
				// (3) provisional profile recovery, whose `availableModels` snapshot is this call.
				if (profileReads >= 3 && !commit) {
					oldModel = models.find(model => model.provider === "fixture-commit" && model.id === commitModel);
					commit = queueCommit({ "fixture-commit": NEW });
					hosts.held = true;
				}
				return models;
			});
			const { session } = await createAgentSession({
				...sharedRegistrySessionOptions(
					commitSession("fixture-commit/missing-model"),
					Settings.isolated({ "modelProfile.default": profileName }),
				),
				extensions: [
					async () => {
						expect(commit).toBeDefined();
						await commit;
						await modelRegistry.refreshProvider("fixture-commit", "online", commitScope);
						// Late recovery still reads the pre-commit cached row for the same provider/id.
						serveStaleLateCatalog = true;
					},
				],
			});
			try {
				expect(commit).toBeDefined();
				expect(oldModel?.baseUrl).toContain(OLD);
				expect(session.model?.id).toBe(commitModel);
				expect(session.model?.baseUrl).toContain(NEW);
				expect(hosts.afterHold).not.toContain(OLD);
			} finally {
				await session.dispose();
			}
		});

		test("profile recovery selected after a commit during credential preflight fails closed", async () => {
			const profileName = "fixture-profile-preflight-commit-profile";
			using hosts = recordHosts();
			await seedProviders({ "fixture-commit": OLD });
			await modelRegistry.refreshProvider("fixture-commit", "online", commitScope);
			const profiles = modelRegistry.getModelProfiles.bind(modelRegistry);
			let profileReads = 0;
			using _profiles = vi.spyOn(modelRegistry, "getModelProfiles").mockImplementation(() => {
				profileReads++;
				const next = new Map(profiles());
				next.set(profileName, {
					name: profileName,
					source: "user",
					requiredProviders: [],
					modelMapping: { default: `fixture-commit/${commitModel}` },
				});
				return next;
			});
			let commit: Promise<void> | undefined;
			const getApiKeyForProvider = modelRegistry.getApiKeyForProvider.bind(modelRegistry);
			using _key = vi
				.spyOn(modelRegistry, "getApiKeyForProvider")
				.mockImplementation(async (provider, sessionId, baseUrl, credentialOptions) => {
					if (!commit && profileReads >= 2 && provider === "fixture-commit") {
						hosts.held = true;
						commit = (async () => {
							await queueCommit({ "fixture-commit": NEW });
							await modelRegistry.refreshProvider("fixture-commit", "online", commitScope);
						})();
						await commit;
					}
					return getApiKeyForProvider(provider, sessionId, baseUrl, credentialOptions ?? {});
				});
			const error = await startupError(
				sharedRegistrySessionOptions(
					commitSession("fixture-commit/missing-model"),
					Settings.isolated({ "modelProfile.default": profileName }),
				),
			);
			expect(commit).toBeDefined();
			await commit;
			expect(error.message).toContain("Model fixture-commit/missing-model is no longer available");
			expect(hosts.afterHold).not.toContain(OLD);
		});

		test("a commit during selection that drops the model fails closed instead of switching provider", async () => {
			await seedProviders({ "fixture-commit": OLD });
			using hosts = recordHosts(host => (host === NEW ? [] : [commitModel]));
			let commit: Promise<void> | undefined;
			// Called under the reservation after cleanup and discovery, right before selection.
			const profiles = modelRegistry.getModelProfiles.bind(modelRegistry);
			using _profiles = vi.spyOn(modelRegistry, "getModelProfiles").mockImplementation(() => {
				if (hosts.seen.length > 0 && !commit) {
					commit = queueCommit({ "fixture-commit": NEW });
					hosts.held = true;
				}
				return profiles();
			});
			const error = await startupError(commitSessionOptions(commitSession(`fixture-commit/${commitModel}`)));
			expect(error.message).toContain(`Model fixture-commit/${commitModel} is no longer available`);
			expect(commit).toBeDefined();
			expect(hosts.afterHold).not.toContain(OLD);
		});

		test("startup errors sanitize terminal controls in persisted model selectors", async () => {
			await seedProviders({ "fixture-commit": OLD });
			using hosts = recordHosts(() => ["other-model"]);
			let commit: Promise<void> | undefined;
			const profiles = modelRegistry.getModelProfiles.bind(modelRegistry);
			using _profiles = vi.spyOn(modelRegistry, "getModelProfiles").mockImplementation(() => {
				if (hosts.seen.length > 0 && !commit) {
					commit = queueCommit({ "fixture-commit": NEW });
					hosts.held = true;
				}
				return profiles();
			});
			const error = await startupError(
				commitSessionOptions(
					commitSession("fixture-commit/missing-\x07model"),
					Settings.isolated({ modelRoles: { default: "fixture-commit/other-model" } }),
				),
			);
			expect(commit).toBeDefined();
			await commit;
			expect(error.message).not.toContain("\x07");
			expect(error.message).toContain("Model fixture-commit/missing-model is no longer available");
		});

		test("a commit pending after the unreserved catalog read rejects a stale settings fallback", async () => {
			await seedProviders({ "fixture-commit": OLD });
			using hosts = recordHosts(() => [commitModel]);
			await modelRegistry.refreshProvider("fixture-commit", "online", commitScope);
			const written = Promise.withResolvers<void>();
			let commit: Promise<void> | undefined;
			const settings = Settings.isolated({ modelRoles: { default: `fixture-commit/${commitModel}` } });
			const getModelRole = settings.getModelRole.bind(settings);
			// The unreserved path snapshots the available catalog before it reads the default role.
			// Queue a provider-setup commit there and hold its reload on the config write.
			using _role = vi.spyOn(settings, "getModelRole").mockImplementation(role => {
				const value = getModelRole(role);
				if (!commit) {
					commit = modelRegistry.refresh("offline", commitScope, written.promise);
					hosts.held = true;
				}
				return value;
			});
			const error = await startupError(
				sharedRegistrySessionOptions(commitSession("fixture-commit/missing-model"), settings),
			);
			expect(error.message).toContain("Model fixture-commit/missing-model is no longer available");
			expect(commit).toBeDefined();
			writeProviders({ "fixture-commit": NEW });
			written.resolve();
			await commit;
			expect(hosts.afterHold).toEqual([]);
		});

		test("a commit before selection rejects a fallback outside the saved chain", async () => {
			await seedProviders({ "fixture-commit": OLD });
			using hosts = recordHosts(() => ["other-model"]);
			let commit: Promise<void> | undefined;
			// Called under the reservation after cleanup and discovery, right before selection.
			const profiles = modelRegistry.getModelProfiles.bind(modelRegistry);
			using _profiles = vi.spyOn(modelRegistry, "getModelProfiles").mockImplementation(() => {
				if (hosts.seen.length > 0 && !commit) {
					commit = queueCommit({ "fixture-commit": NEW });
					hosts.held = true;
				}
				return profiles();
			});
			const error = await startupError(
				commitSessionOptions(
					commitSession("fixture-commit/missing-model"),
					Settings.isolated({ modelRoles: { default: "fixture-commit/other-model" } }),
				),
			);
			expect(error.message).toContain("Model fixture-commit/missing-model is no longer available");
			expect(commit).toBeDefined();
			await commit;
			expect(hosts.seen[0]).toBe(OLD);
			// Reject before attempting to rebind the unrelated fallback at either endpoint.
			expect(hosts.afterHold).toEqual([]);
		});

		test("a commit before selection keeps a model-less unavailable-pin session and its diagnostic", async () => {
			await seedProviders({ "fixture-commit": OLD });
			using hosts = recordHosts();
			let commit: Promise<void> | undefined;
			// Called under the reservation after cleanup, right before selection.
			const profiles = modelRegistry.getModelProfiles.bind(modelRegistry);
			using _profiles = vi.spyOn(modelRegistry, "getModelProfiles").mockImplementation(() => {
				if (!commit) {
					commit = queueCommit({ "fixture-commit": NEW });
					hosts.held = true;
				}
				return profiles();
			});
			const { session, modelFallbackMessage } = await createAgentSession(
				commitSessionOptions(unavailablePinSession(`fixture-commit/${commitModel}`)),
			);
			try {
				expect(commit).toBeDefined();
				await commit;
				expect(session.model).toBeUndefined();
				expect(modelFallbackMessage).toContain("Saved session credential is unavailable");
				expect(modelFallbackMessage).toContain("Re-pin a credential or select AUTO explicitly");
				expect(authStorage.hasSessionCredentialUnavailable("fixture-commit", commitScope)).toBe(true);
			} finally {
				await session.dispose();
			}
		});

		test("a commit pending at acquisition keeps a model-less unavailable-pin session and its diagnostic", async () => {
			await seedProviders({ "fixture-commit": OLD });
			using hosts = recordHosts();
			await modelRegistry.refreshProvider("fixture-commit", "online", commitScope);
			const written = Promise.withResolvers<void>();
			const commit = modelRegistry.refresh("offline", commitScope, written.promise);
			const reserve = modelRegistry.reserveSavedModelRestore.bind(modelRegistry);
			using _reserve = vi.spyOn(modelRegistry, "reserveSavedModelRestore").mockImplementation(scope => {
				const reservation = reserve(scope);
				if (!hosts.held) {
					writeProviders({ "fixture-commit": NEW });
					written.resolve();
					hosts.held = true;
				}
				return reservation;
			});
			const { session, modelFallbackMessage } = await createAgentSession(
				commitSessionOptions(unavailablePinSession(`fixture-commit/${commitModel}`)),
			);
			try {
				await commit;
				expect(session.model).toBeUndefined();
				expect(modelFallbackMessage).toContain("Saved session credential is unavailable");
				expect(modelFallbackMessage).toContain("Re-pin a credential or select AUTO explicitly");
				expect(authStorage.hasSessionCredentialUnavailable("fixture-commit", commitScope)).toBe(true);
			} finally {
				await session.dispose();
			}
		});

		for (const auth of [
			{ pin: false, keyless: false },
			{ pin: false, keyless: true },
		])
			test(`a cached id the committed endpoint dropped is not rebound (${auth.keyless ? "keyless" : "unpinned"})`, async () => {
				await seedProviders({ "fixture-commit": OLD }, auth);
				using hosts = recordHosts(host => (host === NEW ? ["other-model"] : [commitModel]));
				let commit: Promise<void> | undefined;
				const error = await startupError({
					...commitSessionOptions(commitSession(`fixture-commit/${commitModel}`)),
					extensions: [
						() => {
							commit = queueCommit({ "fixture-commit": NEW });
							hosts.held = true;
						},
					],
				});
				expect(error.message).toContain(`Model fixture-commit/${commitModel} is no longer available`);
				expect(commit).toBeDefined();
				expect(hosts.seen[0]).toBe(OLD);
				expect(hosts.afterHold).toEqual([NEW]);
			});

		test("a startup failure with a queued commit propagates and lets the commit run", async () => {
			await seedProviders({ "fixture-commit": OLD });
			using _hosts = recordHosts();
			const reserve = modelRegistry.reserveSavedModelRestore.bind(modelRegistry);
			let reserved = false;
			using _reserve = vi.spyOn(modelRegistry, "reserveSavedModelRestore").mockImplementation(async scope => {
				const release = await reserve(scope);
				reserved = true;
				return release;
			});
			let commit: Promise<void> | undefined;
			const profiles = modelRegistry.getModelProfiles.bind(modelRegistry);
			using _profiles = vi.spyOn(modelRegistry, "getModelProfiles").mockImplementation(() => {
				if (!reserved) return profiles();
				// Queued behind the holder: it can run only once the failed startup releases.
				commit ??= queueCommit({ "fixture-commit": NEW });
				throw new Error("fixture startup failure");
			});
			await expect(
				createAgentSession(commitSessionOptions(commitSession(`fixture-commit/${commitModel}`))),
			).rejects.toThrow("fixture startup failure");
			await commit;
			expect(modelRegistry.hasPendingSavedModelCommit()).toBe(false);
			await modelRegistry.refreshProvider("fixture-commit", "online", "after-failure");
			expect(modelRegistry.find("fixture-commit", commitModel)?.baseUrl).toContain(NEW);
		});

		test("dispose settles restore holders, pending commits and waiters without reloading", async () => {
			await seedProviders({ "fixture-commit": OLD });
			using hosts = recordHosts();
			const release = await modelRegistry.reserveSavedModelRestore(commitScope);
			const written = Promise.withResolvers<void>();
			const commit = modelRegistry.refresh("offline", commitScope, written.promise);
			const foreignRefresh = modelRegistry.refreshProvider("fixture-commit", "online", "foreign-scope");
			const foreignReserve = modelRegistry.reserveSavedModelRestore("foreign-scope");
			foreignReserve.catch(() => undefined);
			using reloads = vi.spyOn(ConfigFile.prototype, "getMtimeMs");
			await modelRegistry.dispose();
			await foreignRefresh;
			await expect(foreignReserve).rejects.toThrow("disposed");
			await expect(modelRegistry.reserveSavedModelRestore(commitScope)).rejects.toThrow("disposed");
			written.resolve();
			await commit;
			release();
			release();
			expect(hosts.seen).toEqual([]);
			expect(reloads).not.toHaveBeenCalled();
		});

		test("dispose settles a same-scope refresh queued behind a commit whose write never completes", async () => {
			await seedProviders({ "fixture-commit": OLD });
			using hosts = recordHosts();
			const commit = modelRegistry.refresh("offline", commitScope, Promise.withResolvers<void>().promise);
			const follower = modelRegistry.refreshProvider("fixture-commit", "online", commitScope);
			await modelRegistry.dispose();
			await commit;
			await follower;
			expect(hosts.seen).toEqual([]);
		});

		test("a commit reload waiting on a stalled holder is bounded without publishing over the lease", async () => {
			const boundedModelsPath = path.join(tempDir, "bounded-models.yml");
			const bounded = new ModelRegistry(authStorage, boundedModelsPath, Settings.isolated(), {
				automaticRefresh: false,
				commitReloadWaitTimeoutMs: 40,
			});
			const writeBounded = async (host: string) => {
				await Bun.write(
					boundedModelsPath,
					JSON.stringify({
						providers: {
							"fixture-bounded": {
								baseUrl: `https://${host}`,
								api: "openai-responses",
								auth: "none",
								models: [{ id: commitModel }],
							},
						},
					}),
				);
			};
			try {
				await writeBounded(OLD);
				await bounded.refresh("offline");
				expect(bounded.find("fixture-bounded", commitModel)?.baseUrl).toContain(OLD);

				const releaseHolder = await bounded.reserveSavedModelRestore(commitScope);
				try {
					const written = Promise.withResolvers<void>();
					const reload = bounded.refresh("offline", commitScope, written.promise);
					await writeBounded(NEW);
					written.resolve();
					await expect(reload).rejects.toThrow(/timed out after 40ms.*not published to the model catalog/);
					expect(bounded.hasPendingSavedModelCommit()).toBe(false);
					expect(bounded.hasFailedSavedModelCommit()).toBe(true);
					expect(bounded.find("fixture-bounded", commitModel)?.baseUrl).toContain(OLD);
					await expect(bounded.reserveSavedModelRestore(commitScope)).rejects.toThrow("could not be reloaded");
				} finally {
					releaseHolder();
				}
				// The timed-out reload does not publish late once the holder releases.
				await Bun.sleep(20);
				expect(bounded.find("fixture-bounded", commitModel)?.baseUrl).toContain(OLD);
				// A later successful reload clears the failed commit and publishes the saved configuration.
				await bounded.refresh("offline");
				expect(bounded.hasFailedSavedModelCommit()).toBe(false);
				expect(bounded.find("fixture-bounded", commitModel)?.baseUrl).toContain(NEW);
			} finally {
				await bounded.dispose();
			}
		});

		test("a commit reload waiting on a held dispatch lease is bounded and recovers after release", async () => {
			const boundedModelsPath = path.join(tempDir, "bounded-dispatch-models.yml");
			const bounded = new ModelRegistry(authStorage, boundedModelsPath, Settings.isolated(), {
				automaticRefresh: false,
				commitReloadWaitTimeoutMs: 40,
			});
			const writeBounded = async (host: string) => {
				await Bun.write(
					boundedModelsPath,
					JSON.stringify({
						providers: {
							"fixture-bounded": {
								baseUrl: `https://${host}`,
								api: "openai-responses",
								auth: "none",
								models: [{ id: commitModel }],
							},
						},
					}),
				);
			};
			try {
				await writeBounded(OLD);
				await bounded.refresh("offline");
				const releaseDispatch = bounded.reserveModelDispatch();
				expect(releaseDispatch).toBeDefined();
				try {
					const written = Promise.withResolvers<void>();
					const reload = bounded.refresh("offline", commitScope, written.promise);
					await writeBounded(NEW);
					written.resolve();
					await expect(reload).rejects.toThrow(/timed out after 40ms/);
					expect(bounded.find("fixture-bounded", commitModel)?.baseUrl).toContain(OLD);
					expect(bounded.reserveModelDispatch()).toBeUndefined();
				} finally {
					releaseDispatch?.();
				}
				await bounded.refresh("offline");
				expect(bounded.find("fixture-bounded", commitModel)?.baseUrl).toContain(NEW);
			} finally {
				await bounded.dispose();
			}
		});

		test("a commit reload wait is cancellable without publishing over the live holder", async () => {
			const boundedModelsPath = path.join(tempDir, "bounded-cancel-models.yml");
			const bounded = new ModelRegistry(authStorage, boundedModelsPath, Settings.isolated(), {
				automaticRefresh: false,
				commitReloadWaitTimeoutMs: 5_000,
			});
			const writeBounded = async (host: string) => {
				await Bun.write(
					boundedModelsPath,
					JSON.stringify({
						providers: {
							"fixture-bounded": {
								baseUrl: `https://${host}`,
								api: "openai-responses",
								auth: "none",
								models: [{ id: commitModel }],
							},
						},
					}),
				);
			};
			try {
				await writeBounded(OLD);
				await bounded.refresh("offline");
				const releaseHolder = await bounded.reserveSavedModelRestore(commitScope);
				try {
					const controller = new AbortController();
					const written = Promise.withResolvers<void>();
					const reload = bounded.refresh("offline", commitScope, written.promise, controller.signal);
					await writeBounded(NEW);
					written.resolve();
					controller.abort();
					await expect(reload).rejects.toThrow(/cancelled.*not published to the model catalog/);
					expect(bounded.find("fixture-bounded", commitModel)?.baseUrl).toContain(OLD);
				} finally {
					releaseHolder();
				}
				await bounded.refresh("offline");
				expect(bounded.find("fixture-bounded", commitModel)?.baseUrl).toContain(NEW);
			} finally {
				await bounded.dispose();
			}
		});

		test("a commit reload timed out behind a held catalog queue rejects promptly and never publishes", async () => {
			const boundedModelsPath = path.join(tempDir, "bounded-queued-models.yml");
			const bounded = new ModelRegistry(authStorage, boundedModelsPath, Settings.isolated(), {
				automaticRefresh: false,
				commitReloadWaitTimeoutMs: 40,
			});
			const writeBounded = async (host: string) => {
				await Bun.write(
					boundedModelsPath,
					JSON.stringify({
						providers: {
							"fixture-bounded": {
								baseUrl: `https://${host}`,
								api: "openai-responses",
								auth: "none",
								models: [{ id: commitModel }],
							},
						},
					}),
				);
			};
			const blocker = Promise.withResolvers<void>();
			let held: Promise<void> | undefined;
			let releaseHolder: (() => void) | undefined;
			try {
				using _fetch = hookFetch(() => Response.json({ data: [] }));
				await writeBounded(OLD);
				await bounded.refresh("offline");
				held = bounded.refresh("online", undefined, blocker.promise);
				releaseHolder = await bounded.reserveSavedModelRestore(commitScope);
				const written = Promise.withResolvers<void>();
				const reload = bounded.refresh("offline", commitScope, written.promise);
				await writeBounded(NEW);
				written.resolve();
				const started = Date.now();
				await expect(reload).rejects.toThrow(/timed out after 40ms/);
				expect(Date.now() - started).toBeLessThan(1_000);
				expect(bounded.hasPendingSavedModelCommit()).toBe(false);
				expect(bounded.hasFailedSavedModelCommit()).toBe(true);
				expect(bounded.find("fixture-bounded", commitModel)?.baseUrl).toContain(OLD);
				releaseHolder();
				releaseHolder = undefined;
				// Releasing the earlier queue entry cannot let the cancelled commit publish later.
				await writeBounded(OLD);
				blocker.resolve();
				await held;
				await Bun.sleep(20);
				expect(bounded.find("fixture-bounded", commitModel)?.baseUrl).toContain(OLD);
			} finally {
				releaseHolder?.();
				blocker.resolve();
				await held?.catch(() => undefined);
				await bounded.dispose();
			}
		});

		test("a commit reload cancelled while queued behind an earlier mutation rejects and never publishes", async () => {
			const boundedModelsPath = path.join(tempDir, "bounded-queued-cancel-models.yml");
			const bounded = new ModelRegistry(authStorage, boundedModelsPath, Settings.isolated(), {
				automaticRefresh: false,
				commitReloadWaitTimeoutMs: 5_000,
			});
			const writeBounded = async (host: string) => {
				await Bun.write(
					boundedModelsPath,
					JSON.stringify({
						providers: {
							"fixture-bounded": {
								baseUrl: `https://${host}`,
								api: "openai-responses",
								auth: "none",
								discovery: { type: "openai-models-list" },
								models: [{ id: commitModel }],
							},
						},
					}),
				);
			};
			const fetchEntered = Promise.withResolvers<void>();
			const releaseFetch = Promise.withResolvers<void>();
			try {
				using _fetch = hookFetch(async input => {
					const host = new URL(input instanceof Request ? input.url : String(input)).hostname;
					if (host === OLD) {
						fetchEntered.resolve();
						await releaseFetch.promise;
					}
					return Response.json({ data: [] });
				});
				await writeBounded(OLD);
				await bounded.refresh("offline");
				const earlier = bounded.refresh("online");
				await fetchEntered.promise;
				const controller = new AbortController();
				const written = Promise.withResolvers<void>();
				const reload = bounded.refresh("offline", commitScope, written.promise, controller.signal);
				await writeBounded(NEW);
				written.resolve();
				await Bun.sleep(10);
				controller.abort();
				await expect(reload).rejects.toThrow(/cancelled.*not published to the model catalog/);
				expect(bounded.hasPendingSavedModelCommit()).toBe(false);
				expect(bounded.hasFailedSavedModelCommit()).toBe(true);
				expect(bounded.find("fixture-bounded", commitModel)?.baseUrl).toContain(OLD);
				releaseFetch.resolve();
				await earlier;
				await Bun.sleep(10);
				expect(bounded.find("fixture-bounded", commitModel)?.baseUrl).toContain(OLD);
				expect(bounded.hasFailedSavedModelCommit()).toBe(true);
				await bounded.refresh("offline");
				expect(bounded.hasFailedSavedModelCommit()).toBe(false);
				expect(bounded.find("fixture-bounded", commitModel)?.baseUrl).toContain(NEW);
			} finally {
				releaseFetch.resolve();
				await bounded.dispose();
			}
		});

		test("a commit timeout while queued behind an older refresh is not cleared by that older refresh", async () => {
			const boundedModelsPath = path.join(tempDir, "bounded-queued-timeout-models.yml");
			const bounded = new ModelRegistry(authStorage, boundedModelsPath, Settings.isolated(), {
				automaticRefresh: false,
				commitReloadWaitTimeoutMs: 40,
			});
			const writeBounded = async (host: string) => {
				await Bun.write(
					boundedModelsPath,
					JSON.stringify({
						providers: {
							"fixture-bounded": {
								baseUrl: `https://${host}`,
								api: "openai-responses",
								auth: "none",
								discovery: { type: "openai-models-list" },
								models: [{ id: commitModel }],
							},
						},
					}),
				);
			};
			const fetchEntered = Promise.withResolvers<void>();
			const releaseFetch = Promise.withResolvers<void>();
			try {
				using _fetch = hookFetch(async input => {
					const host = new URL(input instanceof Request ? input.url : String(input)).hostname;
					if (host === OLD) {
						fetchEntered.resolve();
						await releaseFetch.promise;
					}
					return Response.json({ data: [] });
				});
				await writeBounded(OLD);
				await bounded.refresh("offline");
				const earlier = bounded.refresh("online");
				await fetchEntered.promise;
				const written = Promise.withResolvers<void>();
				const reload = bounded.refresh("offline", commitScope, written.promise);
				await writeBounded(NEW);
				written.resolve();
				await expect(reload).rejects.toThrow(/timed out after 40ms/);
				expect(bounded.hasFailedSavedModelCommit()).toBe(true);
				expect(bounded.find("fixture-bounded", commitModel)?.baseUrl).toContain(OLD);
				releaseFetch.resolve();
				await earlier;
				expect(bounded.hasFailedSavedModelCommit()).toBe(true);
				expect(bounded.reserveModelDispatch()).toBeUndefined();
				await expect(bounded.reserveSavedModelRestore(commitScope)).rejects.toThrow("could not be reloaded");
				expect(bounded.find("fixture-bounded", commitModel)?.baseUrl).toContain(OLD);
				await bounded.refresh("offline");
				expect(bounded.hasFailedSavedModelCommit()).toBe(false);
				expect(bounded.find("fixture-bounded", commitModel)?.baseUrl).toContain(NEW);
			} finally {
				releaseFetch.resolve();
				await bounded.dispose();
			}
		});

		test("without a restore, a refresh started right before a settings swap runs under the swapped settings", async () => {
			await seedProviders({ "fixture-commit-a": OLD, "fixture-commit-b": NEW });
			using hosts = recordHosts();
			const refresh = modelRegistry.refresh("online");
			modelRegistry.setScopedSettings(Settings.isolated({ disabledProviders: ["fixture-commit-a"] }));
			await refresh;
			expect(hosts.seen).not.toContain(OLD);
			expect(hosts.seen).toContain(NEW);
			expect(modelRegistry.find("fixture-commit-b", commitModel)).toBeDefined();
		});
	});

	describe("cached listing evidence", () => {
		test("rejects an expired configured discovery cache row as current listing evidence", async () => {
			const provider = "fixture-expired-cache";
			const host = "cache-expired.example.test";
			const modelsPath = path.join(tempDir, "expired-cache-models.yml");
			fs.writeFileSync(
				modelsPath,
				JSON.stringify({
					providers: {
						[provider]: {
							baseUrl: `https://${host}`,
							api: "openai-responses",
							discovery: { type: "openai-models-list" },
						},
					},
				}),
			);
			await authStorage.set(provider, [{ type: "api_key", key: "fixture-key", origin: `https://${host}` }]);
			using _hook = hookFetch(() => Response.json({ data: [{ id: "listed-model" }] }));
			const writer = new ModelRegistry(authStorage, modelsPath, undefined, { automaticRefresh: false });
			try {
				await writer.refreshProvider(provider, "online");
				const listed = writer.find(provider, "listed-model");
				expect(listed).toBeDefined();
				expect(await writer.hasCurrentModelEvidence(listed!, undefined)).toBe(true);
				const cacheDbPath = path.join(path.dirname(modelsPath), "models.db");
				const cached = readModelCache(provider, 24 * 60 * 60 * 1000, Date.now, cacheDbPath);
				expect(cached?.dynamicModelIds).toEqual(["listed-model"]);
				expect(cached?.dynamicModelProvenance).toBeDefined();
				writeModelCache(
					provider,
					Date.now() - 25 * 60 * 60 * 1000,
					cached!.models,
					true,
					cached!.staticFingerprint,
					cacheDbPath,
					cached!.dynamicModelIds,
					cached!.dynamicModelProvenance,
					cached!.discoveryUserAgent,
					cached!.withheldModelIds,
				);
				const observer = new ModelRegistry(authStorage, modelsPath, undefined, { automaticRefresh: false });
				try {
					expect(await observer.hasCurrentModelEvidence(listed!, undefined)).toBe(false);
				} finally {
					await observer.dispose();
				}
			} finally {
				await writer.dispose();
			}
		});

		test("distinguishes an authoritative empty descriptor listing from a failed empty cache write", async () => {
			authStorage.setRuntimeApiKey("anthropic", "same-account");
			const modelsPath = path.join(tempDir, "descriptor-empty-models.yml");
			using _hook = hookFetch(input => {
				if (String(input) === "https://models.dev/api.json") return Response.json({});
				return Response.json({ data: [] });
			});
			const writer = new ModelRegistry(authStorage, modelsPath, undefined, { automaticRefresh: false });
			try {
				await writer.refreshProvider("anthropic", "online");
				const cacheDbPath = path.join(path.dirname(modelsPath), "models.db");
				const cached = readModelCache("anthropic", 24 * 60 * 60 * 1000, Date.now, cacheDbPath);
				expect(cached?.dynamicModelIds).toEqual([]);
				expect(cached?.authoritative).toBe(true);
				const conclusive = new ModelRegistry(authStorage, modelsPath, undefined, { automaticRefresh: false });
				try {
					expect(await conclusive.hasCurrentProviderListingEvidence("anthropic", undefined)).toBe(true);
				} finally {
					await conclusive.dispose();
				}
				writeModelCache(
					"anthropic",
					Date.now(),
					[],
					false,
					cached!.staticFingerprint,
					cacheDbPath,
					[],
					cached!.dynamicModelProvenance,
					cached!.discoveryUserAgent,
					[],
				);
				const failed = new ModelRegistry(authStorage, modelsPath, undefined, { automaticRefresh: false });
				try {
					expect(await failed.hasCurrentProviderListingEvidence("anthropic", undefined)).toBe(false);
				} finally {
					await failed.dispose();
				}
			} finally {
				await writer.dispose();
			}
		});

		test("keeps public metadata rows out of endpoint-returned descriptor evidence for direct and adopted catalogs", async () => {
			authStorage.setRuntimeApiKey("anthropic", "same-account");
			const modelsPath = path.join(tempDir, "descriptor-public-models.yml");
			const first = new ModelRegistry(authStorage, modelsPath, undefined, { automaticRefresh: false });
			const second = new ModelRegistry(authStorage, modelsPath, undefined, { automaticRefresh: false });
			try {
				let requests = 0;
				using _hook = hookFetch(async input => {
					if (String(input) === "https://models.dev/api.json")
						return Response.json({
							anthropic: {
								models: {
									"fixture-public": {
										name: "Public",
										tool_call: true,
										modalities: { input: ["text"] },
										cost: { input: 1, output: 1 },
										limit: { context: 128000, output: 8192 },
									},
								},
							},
						});
					const request = ++requests;
					if (request === 2) await second.refreshProvider("anthropic", "online");
					return Response.json({ data: [{ id: `catalog-${request}` }] });
				});
				await first.refreshProvider("anthropic", "online");
				const directPublic = first.find("anthropic", "fixture-public");
				expect(directPublic).toBeDefined();
				expect(await first.hasCurrentModelEvidence(directPublic!, undefined)).toBe(false);
				expect(await first.hasCurrentModelEvidence(first.find("anthropic", "catalog-1")!, undefined)).toBe(true);
				await first.refreshProvider("anthropic", "online");
				expect(requests).toBe(3);
				const adoptedPublic = first.find("anthropic", "fixture-public");
				expect(adoptedPublic).toBeDefined();
				expect(await first.hasCurrentModelEvidence(adoptedPublic!, undefined)).toBe(false);
			} finally {
				await first.dispose();
				await second.dispose();
			}
		});

		test("recognizes a fresh same-scope Copilot OAuth cache without live evidence", async () => {
			await authStorage.set("github-copilot", [
				{
					type: "oauth",
					access: "ghu_enterprise_token_456",
					refresh: "ghu_enterprise_token_456",
					expires: Date.now() + 60 * 60 * 1000,
					enterpriseUrl: "ghe.example.com",
				},
			]);
			const modelsPath = path.join(tempDir, "copilot-cache-models.yml");
			using _hook = hookFetch(input => {
				const url = input instanceof Request ? input.url : String(input);
				if (url !== "https://copilot-api.ghe.example.com/models") throw new Error(`Unexpected URL: ${url}`);
				return Response.json({ data: [{ id: "fixture-copilot-list", name: "Fixture Copilot" }] });
			});
			const writer = new ModelRegistry(authStorage, modelsPath, undefined, { automaticRefresh: false });
			try {
				await writer.refreshProvider("github-copilot", "online");
				const model = writer.find("github-copilot", "fixture-copilot-list");
				expect(model).toBeDefined();
				expect(await writer.hasCurrentModelEvidence(model!, undefined)).toBe(true);
				const observer = new ModelRegistry(authStorage, modelsPath, undefined, { automaticRefresh: false });
				try {
					expect(await observer.hasCurrentProviderListingEvidence("github-copilot", undefined)).toBe(true);
					expect(await observer.hasCurrentModelEvidence(model!, undefined)).toBe(true);
				} finally {
					await observer.dispose();
				}
			} finally {
				await writer.dispose();
			}
		});
	});
});
