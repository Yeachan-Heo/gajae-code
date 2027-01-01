import { describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { closeModelCache, getBundledModel, type Model } from "@gajae-code/ai";
import { exactRemoveDirectoryTree, snapshotDirectoryTree } from "@gajae-code/natives";
import { getAgentDir, hookFetch, postmortem, setAgentDir, TempDir } from "@gajae-code/utils";
import { type Args, parseArgs } from "../src/cli/args";
import {
	FILE_LOCK_CLOUD_SYNC_HINT,
	FileLockAcquireError,
	FileLockStagingCleanupError,
	FileLockTestHooks,
	withFileLock,
} from "../src/config/file-lock";
import { ModelRegistry, ModelsConfigFile } from "../src/config/model-registry";
import { resetSettingsForTest, Settings } from "../src/config/settings";
import { SETTINGS_SCHEMA } from "../src/config/settings-schema";
import { resolveMachineLocalUpdateChannel } from "../src/config/update-channel";
import {
	classifyStartupUpdateRoute,
	getChangelogForDisplay,
	initializeInteractiveModeWithStartupUpdate,
	runRootCommand,
	StartupUpdateOrchestrator,
	type StartupUpdateRoute,
	shouldNotifyModelFallback,
} from "../src/main";
import { getSettingsForTab } from "../src/modes/components/settings-defs";
import type { InteractiveMode } from "../src/modes/interactive-mode";
import { type CreateAgentSessionOptions, type CreateAgentSessionResult, createAgentSession } from "../src/sdk";
import type { AgentSession } from "../src/session/agent-session";
import { AuthStorage } from "../src/session/auth-storage";
import { SessionManager } from "../src/session/session-manager";
import { EventBus } from "../src/utils/event-bus";

const alternateRoutes: Array<{
	name: StartupUpdateRoute;
	parsed: { print?: boolean; mode?: "text" | "json" | "acp" };
	autoPrint: boolean;
}> = [
	{ name: "print", parsed: { print: true }, autoPrint: false },
	{ name: "text", parsed: { mode: "text" }, autoPrint: false },
	{ name: "text", parsed: { mode: "json" }, autoPrint: false },
	{ name: "acp", parsed: { mode: "acp" }, autoPrint: false },
	{ name: "text", parsed: {}, autoPrint: true },
];

const testModel = getBundledModel("anthropic", "claude-sonnet-4-5");
if (!testModel) throw new Error("Expected bundled test model");

function rootArgs(overrides: Partial<Args> = {}): Args {
	return {
		messages: [],
		fileArgs: [],
		unknownFlags: new Map(),
		noSession: true,
		noSkills: true,
		noRules: true,
		noTools: true,
		noLsp: true,
		...overrides,
	};
}

const FAKE_SESSION_ID = "startup-update-contract-session";

function fakeSessionResult(): CreateAgentSessionResult {
	let activeModel = testModel;
	const session = {
		sessionId: FAKE_SESSION_ID,
		get model() {
			return activeModel;
		},
		extensionRunner: undefined,
		getConfiguredModelChain: () => undefined,
		hasRecoveredDefaultFallbackChain: () => false,
		setConfiguredModelChain: () => {},
		seedDefaultFallbackResolution: () => {},
		setModelTemporary: async (model: typeof testModel) => {
			activeModel = model;
		},
		setUnavailableModelProfile: () => {},
		getUnavailableModelProfile: () => undefined,
		getBackgroundActivity: () => ({ running: () => 0, onChange: () => () => {} }),
		subscribe: () => () => {},
		dispose: async () => {},
	} as unknown as AgentSession;
	return {
		session,
		extensionsResult: {},
		setToolUIContext: () => {},
		eventBus: new EventBus(),
	} as unknown as CreateAgentSessionResult;
}

describe("startup update contract", () => {
	it("suppresses model fallback notifications only during interactive auth bootstrap", () => {
		expect(shouldNotifyModelFallback(true, true)).toBe(false);
		expect(shouldNotifyModelFallback(undefined, true)).toBe(true);
		expect(shouldNotifyModelFallback(true, false)).toBe(true);
	});

	it("keeps the concise startup-check metadata accurate", () => {
		const setting = SETTINGS_SCHEMA["startup.checkUpdate"];

		expect(setting.default).toBe(true);
		expect(setting.ui.description).toContain("At interactive startup, notify");
		expect(setting.ui.description).toContain("never install");
		expect(setting.ui.description).toContain("`gjc update` installs the matching GitHub release binary");
		expect(setting.ui.description).toContain(
			"Source, linked, and unrecognized installs stay on their original method",
		);
	});
	it("displays the changelog without rewriting malformed global YAML", async () => {
		using tempDir = TempDir.createSync("@gjc-malformed-changelog-");
		const agentDir = path.join(tempDir.path(), "agent");
		const malformed = "notifications: [";
		await Bun.write(path.join(agentDir, "config.yml"), malformed);
		resetSettingsForTest();
		const activeSettings = await Settings.init({ cwd: tempDir.path(), agentDir });
		try {
			expect(activeSettings.canWriteDurableConfig()).toBe(false);
			expect(await getChangelogForDisplay(rootArgs())).toBeDefined();
			expect(() => activeSettings.set("lastChangelogVersion", "0.0.0")).toThrow("Repair config.yml");
			expect(await Bun.file(path.join(agentDir, "config.yml")).text()).toBe(malformed);
		} finally {
			resetSettingsForTest();
		}
	});

	it("classifies every noninteractive launch route and starts no checker for them", () => {
		for (const { name, parsed, autoPrint } of alternateRoutes) {
			let checks = 0;
			let notifications = 0;
			expect(classifyStartupUpdateRoute(parsed, autoPrint)).toBe(name);

			const startupUpdate = new StartupUpdateOrchestrator(
				classifyStartupUpdateRoute(parsed, autoPrint),
				() => true,
				async () => {
					checks++;
					return "999.0.0";
				},
			);
			startupUpdate.startBeforeInteractiveInitialization();
			startupUpdate.attachAfterInteractiveInitialization(() => notifications++);

			expect(checks).toBe(0);
			expect(notifications).toBe(0);
		}
	});

	it("does not check or notify when interactive startup checking is disabled", () => {
		let checks = 0;
		let notifications = 0;
		const startupUpdate = new StartupUpdateOrchestrator(
			"interactive",
			() => false,
			async () => {
				checks++;
				return "999.0.0";
			},
		);

		startupUpdate.startBeforeInteractiveInitialization();
		startupUpdate.attachAfterInteractiveInitialization(() => notifications++);

		expect(checks).toBe(0);
		expect(notifications).toBe(0);
	});

	it("reaches real mode initialization while the interactive check remains pending", async () => {
		expect(classifyStartupUpdateRoute({}, false)).toBe("interactive");
		const versionCheck = Promise.withResolvers<string | undefined>();
		const initReached = Promise.withResolvers<void>();
		const releaseInit = Promise.withResolvers<void>();
		const events: string[] = [];
		const startupUpdate = new StartupUpdateOrchestrator(
			"interactive",
			() => true,
			async () => {
				events.push("check-start");
				return await versionCheck.promise;
			},
		);
		const mode = {
			init: async () => {
				events.push("mode-init");
				initReached.resolve();
				await releaseInit.promise;
			},
			showNewVersionNotification: (version: string) => {
				events.push(`notify:${version}`);
			},
		};

		startupUpdate.startBeforeInteractiveInitialization();
		const initialized = initializeInteractiveModeWithStartupUpdate(mode, startupUpdate);
		await initReached.promise;
		expect(events).toEqual(["check-start", "mode-init"]);

		releaseInit.resolve();
		await initialized;
		expect(events).toEqual(["check-start", "mode-init"]);

		const notified = Promise.withResolvers<void>();
		mode.showNewVersionNotification = version => {
			events.push(`notify:${version}`);
			notified.resolve();
		};
		versionCheck.resolve("999.0.0");
		await notified.promise;
		expect(events).toEqual(["check-start", "mode-init", "notify:999.0.0"]);
	});

	it("does not attach notification delivery until real mode initialization completes", async () => {
		const versionCheck = Promise.withResolvers<string | undefined>();
		const releaseInit = Promise.withResolvers<void>();
		const notified = Promise.withResolvers<void>();
		const events: string[] = [];
		const startupUpdate = new StartupUpdateOrchestrator(
			"interactive",
			() => true,
			() => versionCheck.promise,
		);
		const mode = {
			init: async () => {
				events.push("mode-init");
				await releaseInit.promise;
			},
			showNewVersionNotification: (version: string) => {
				events.push(`notify:${version}`);
				notified.resolve();
			},
		};

		startupUpdate.startBeforeInteractiveInitialization();
		const initialized = initializeInteractiveModeWithStartupUpdate(mode, startupUpdate);
		versionCheck.resolve("999.0.0");
		await Promise.resolve();
		expect(events).toEqual(["mode-init"]);

		releaseInit.resolve();
		await initialized;
		await notified.promise;
		expect(events).toEqual(["mode-init", "notify:999.0.0"]);
	});

	it("consumes rejected checks without blocking real initialization or notifying", async () => {
		const deferred = Promise.withResolvers<string | undefined>();
		let initialized = false;
		let notifications = 0;
		const startupUpdate = new StartupUpdateOrchestrator(
			"interactive",
			() => true,
			async () => await deferred.promise,
		);
		const mode = {
			init: async () => {
				initialized = true;
			},
			showNewVersionNotification: () => {
				notifications += 1;
			},
		};

		startupUpdate.startBeforeInteractiveInitialization();
		await initializeInteractiveModeWithStartupUpdate(mode, startupUpdate);
		expect(initialized).toBe(true);

		deferred.reject(new Error("registry unavailable"));
		await Bun.sleep(0);
		expect(notifications).toBe(0);
	});

	it("routes every noninteractive launch through runRootCommand without starting the checker", async () => {
		const cases: Array<{
			name: string;
			args: Partial<Args>;
			pipedInput?: string;
			expectedRunner: "acp" | "print";
			expectedInitialMessage?: string;
		}> = [
			{ name: "print", args: { print: true }, expectedRunner: "print" },
			{ name: "text", args: { mode: "text" }, expectedRunner: "print" },
			{ name: "json", args: { mode: "json" }, expectedRunner: "print" },
			{ name: "acp", args: { mode: "acp" }, expectedRunner: "acp" },
			{
				name: "auto-print",
				args: {},
				pipedInput: "piped prompt",
				expectedRunner: "print",
				expectedInitialMessage: "piped prompt",
			},
			{
				name: "positional-auto-print",
				args: { messages: ["hello"] },
				pipedInput: "pipe context",
				expectedRunner: "print",
				expectedInitialMessage: "pipe context\nhello",
			},
		];

		for (const testCase of cases) {
			using tempDir = TempDir.createSync("@gjc-startup-route-");
			const authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
			const originalNoTitle = Bun.env.PI_NO_TITLE;
			let checks = 0;
			const runners: string[] = [];
			let pipedInputReads = 0;
			let sessionOptions: CreateAgentSessionOptions | undefined;
			let initialMessage: string | undefined;
			const quitCalls: number[] = [];
			try {
				const parsed =
					testCase.expectedRunner === "acp"
						? ({ messages: [], fileArgs: [], unknownFlags: new Map(), ...testCase.args } satisfies Args)
						: rootArgs(testCase.args);
				await runRootCommand(parsed, [], {
					createAgentSession: async options => {
						sessionOptions = options;
						return fakeSessionResult();
					},
					discoverAuthStorage: async () => authStorage,
					settings: Settings.isolated({ "marketplace.autoUpdate": "off", "startup.checkUpdate": true }),
					suppressProcessExit: true,
					startupUpdate: {
						check: async () => {
							checks += 1;
							return "999.0.0";
						},
					},
					initTheme: async () => {},
					readPipedInput: async () => {
						pipedInputReads += 1;
						return testCase.pipedInput;
					},
					runStartupCredentialAutoImportIfNeeded: async () => undefined,
					runAcpMode: async () => {
						runners.push("acp");
					},
					runPrintMode: async (_session, options) => {
						runners.push("print");
						initialMessage = options.initialMessage;
					},
					quit: async code => {
						quitCalls.push(code);
					},
				});
				expect(checks, testCase.name).toBe(0);
				expect(quitCalls, testCase.name).toEqual([]);
				expect(runners, testCase.name).toEqual([testCase.expectedRunner]);
				expect(pipedInputReads, testCase.name).toBe(testCase.expectedRunner === "acp" ? 0 : 1);
				expect(initialMessage, testCase.name).toBe(testCase.expectedInitialMessage);
				if (testCase.expectedRunner === "print") {
					// Print parents need a private SDK host endpoint for authenticated parent-owner enrollment.
					expect(sessionOptions?.sdkHostModeSupported, testCase.name).toBe(true);
				} else {
					expect(sessionOptions, testCase.name).toBeUndefined();
				}
			} finally {
				authStorage.close();
				if (originalNoTitle === undefined) delete Bun.env.PI_NO_TITLE;
				else Bun.env.PI_NO_TITLE = originalNoTitle;
			}
		}
	}, 30_000);

	it("forwards CLI model and thinking to SDK-backed ACP startup controls", async () => {
		using tempDir = TempDir.createSync("@gjc-acp-startup-options-");
		const authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		const originalNoTitle = Bun.env.PI_NO_TITLE;
		let options: { agentDir?: string; startupOptions?: { modelId?: string; thinkingLevel?: string } } | undefined;
		try {
			await runRootCommand(
				{
					messages: [],
					fileArgs: [],
					unknownFlags: new Map(),
					mode: "acp",
					model: `${testModel.provider}/${testModel.id}`,
					thinking: "high" as Args["thinking"],
				},
				[],
				{
					discoverAuthStorage: async () => authStorage,
					settings: Settings.isolated({ "marketplace.autoUpdate": "off", "startup.checkUpdate": true }),
					suppressProcessExit: true,
					initTheme: async () => {},
					readPipedInput: async () => undefined,
					runStartupCredentialAutoImportIfNeeded: async () => undefined,
					runAcpMode: async input => {
						options = input;
					},
				},
			);
			expect(options?.startupOptions).toEqual({
				modelId: `${testModel.provider}/${testModel.id}`,
				thinkingLevel: "high",
			});
		} finally {
			authStorage.close();
			if (originalNoTitle === undefined) delete Bun.env.PI_NO_TITLE;
			else Bun.env.PI_NO_TITLE = originalNoTitle;
		}
	});

	it("admits a selected literal cache through the normal print root registry", async () => {
		using tempDir = TempDir.createSync("@gjc-print-cache-startup-");
		const agentDir = path.join(tempDir.path(), "agent");
		const modelsPath = path.join(agentDir, "models.yml");
		const authPath = path.join(agentDir, "auth.db");
		const cacheDbPath = path.join(agentDir, "models.db");
		const provider = "fixture-main-discovery";
		const modelId = "discovered-only-model";
		const baseUrl = "https://main-discovery.example.test/v1";
		const wrongKey = ["fixture", "literal", "wrong"].join("-");
		const selectedKey = ["fixture", "literal", "selected"].join("-");
		const originalAgentDir = getAgentDir();
		const originalRelocate = ModelsConfigFile.relocate.bind(ModelsConfigFile);
		let restoreRelocate: (() => void) | undefined;
		let restorePostRefresh: (() => void) | undefined;
		let observedModel: Model | undefined;
		let observedFallback: string | undefined;
		let printedModel: Model | undefined;
		let startupRequests = 0;
		let postCreateRefreshes = 0;
		const admissions: boolean[] = [];
		const validations: boolean[] = [];

		try {
			await Bun.write(
				modelsPath,
				JSON.stringify({
					providers: {
						[provider]: {
							baseUrl,
							api: "openai-responses",
							discovery: { type: "openai-models-list" },
						},
					},
				}),
			);
			const seedAuth = await AuthStorage.create(authPath);
			const origin = new URL(baseUrl).origin;
			await seedAuth.set(provider, [
				{ type: "api_key", key: wrongKey, origin },
				{ type: "api_key", key: selectedKey, origin },
			]);
			const selectedRow = seedAuth.listCredentialInventory(provider)[1];
			if (selectedRow?.credentialKind !== "api_key") throw new Error("Expected selected API-key fixture row");
			const seedRegistry = new ModelRegistry(seedAuth, modelsPath);
			expect(await seedAuth.getApiKey(provider, undefined, { baseUrl })).toBe(wrongKey);
			using _seedFetch = hookFetch((input, init) => {
				expect(String(input)).toBe(`${baseUrl}/models`);
				expect(new Headers(init?.headers).get("Authorization")).toBe(`Bearer ${selectedKey}`);
				return new Response(JSON.stringify({ data: [{ id: modelId }] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			});
			await seedRegistry.refreshProvider(provider, "online");
			seedAuth.close();
			closeModelCache(cacheDbPath);

			setAgentDir(agentDir);
			const isolatedModelsConfig = originalRelocate(modelsPath);
			const relocateSpy = vi
				.spyOn(ModelsConfigFile, "relocate")
				.mockImplementation(requestedPath =>
					requestedPath === undefined ? isolatedModelsConfig : originalRelocate(requestedPath),
				);
			restoreRelocate = () => relocateSpy.mockRestore();
			const rootAuth = await AuthStorage.create(authPath);
			const originalAdmission = ModelRegistry.prototype.admitCachedProviderForStoredLiteralCredential;
			using _admissionSpy = vi
				.spyOn(ModelRegistry.prototype, "admitCachedProviderForStoredLiteralCredential")
				.mockImplementation(function (this: ModelRegistry, providerId, selector) {
					const admitted = originalAdmission.call(this, providerId, selector);
					admissions.push(admitted);
					return admitted;
				});
			using _blockedStartupFetch = hookFetch(() => {
				startupRequests += 1;
				return Promise.reject(new Error("print startup provider request"));
			});
			const originalValidation = ModelRegistry.prototype.validateModelForStoredLiteralCredential;
			using _validationSpy = vi
				.spyOn(ModelRegistry.prototype, "validateModelForStoredLiteralCredential")
				.mockImplementation(function (this: ModelRegistry, providerId, selectedModelId, selector) {
					const validated = originalValidation.call(this, providerId, selectedModelId, selector);
					validations.push(validated);
					return validated;
				});

			await runRootCommand(
				rootArgs({
					mode: "text",
					model: `${provider}/${modelId}`,
					credential: `${provider}/id:${selectedRow.id}`,
				}),
				[],
				{
					createAgentSession: async (options = {}) => {
						const rootRegistry = options.modelRegistry;
						if (!rootRegistry) throw new Error("Expected main-owned root registry");
						const refreshSpy = vi.spyOn(rootRegistry, "refreshInBackground").mockImplementation(() => {
							postCreateRefreshes += 1;
						});
						restorePostRefresh = () => refreshSpy.mockRestore();
						const result = await createAgentSession(options);
						observedModel = result.session.model;
						observedFallback = result.modelFallbackMessage;
						if (!observedModel) {
							await result.session.dispose();
							return fakeSessionResult();
						}
						return result;
					},
					discoverAuthStorage: async () => rootAuth,
					settings: Settings.isolated({ "marketplace.autoUpdate": "off", "startup.checkUpdate": false }),
					suppressProcessExit: true,
					initTheme: async () => {},
					readPipedInput: async () => undefined,
					runStartupCredentialAutoImportIfNeeded: async () => undefined,
					runPrintMode: async session => {
						printedModel = session.model;
						await session.dispose();
					},
					quit: async () => {},
				},
			);

			expect(admissions).toEqual([true]);
			expect(observedModel).toMatchObject({ provider, id: modelId });
			expect(validations).toEqual([true]);
			expect(observedFallback).toBeUndefined();
			expect(printedModel).toMatchObject({ provider, id: modelId });
			expect(startupRequests).toBe(0);
			expect(postCreateRefreshes).toBe(0);
		} finally {
			restorePostRefresh?.();
			restoreRelocate?.();
			closeModelCache(cacheDbPath);
			closeModelCache();
			setAgentDir(originalAgentDir);
			resetSettingsForTest();
		}
	});
	it("forwards CLI --mcp-config as mcpConfigPath to local SDK session startup", async () => {
		using tempDir = TempDir.createSync("@gjc-mcp-config-startup-options-");
		const authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		const configPath = path.join(tempDir.path(), "explicit-mcp.json");
		let sessionOptions: CreateAgentSessionOptions | undefined;
		try {
			await runRootCommand(
				parseArgs([
					"--mode",
					"text",
					"--mcp-config",
					configPath,
					"--no-session",
					"--no-skills",
					"--no-rules",
					"--no-tools",
					"--no-lsp",
				]),
				[],
				{
					createAgentSession: async options => {
						sessionOptions = options;
						return fakeSessionResult();
					},
					discoverAuthStorage: async () => authStorage,
					settings: Settings.isolated({ "marketplace.autoUpdate": "off", "startup.checkUpdate": false }),
					suppressProcessExit: true,
					initTheme: async () => {},
					readPipedInput: async () => undefined,
					runStartupCredentialAutoImportIfNeeded: async () => undefined,
					runPrintMode: async () => {},
				},
			);

			expect(sessionOptions?.mcpConfigPath).toBe(configPath);
			expect(sessionOptions?.mcpManager).toBeUndefined();
		} finally {
			authStorage.close();
		}
	});

	it("preserves print-mode status, cleans up owners, and does not dispose the session twice", async () => {
		using tempDir = TempDir.createSync("@gjc-print-exit-");
		const authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		const originalNoTitle = Bun.env.PI_NO_TITLE;
		const originalExitCode = process.exitCode;
		let disposeCalls = 0;
		const cleanupSpy = vi.spyOn(postmortem, "cleanup").mockResolvedValue(undefined);
		const sessionResult = fakeSessionResult();
		const quitCalls: number[] = [];
		sessionResult.session.dispose = async () => {
			disposeCalls += 1;
		};

		try {
			process.exitCode = 0;
			await runRootCommand(rootArgs({ mode: "text" }), [], {
				createAgentSession: async () => sessionResult,
				discoverAuthStorage: async () => authStorage,
				settings: Settings.isolated({ "marketplace.autoUpdate": "off", "startup.checkUpdate": false }),
				initTheme: async () => {},
				readPipedInput: async () => undefined,
				runStartupCredentialAutoImportIfNeeded: async () => undefined,
				runPrintMode: async session => {
					process.exitCode = 78;
					await session.dispose();
				},
				quit: async code => {
					quitCalls.push(code);
				},
			});

			expect(disposeCalls).toBe(1);
			expect(cleanupSpy).toHaveBeenCalledTimes(1);
			expect(process.exitCode).toBe(78);
			expect(quitCalls).toEqual([78]);
		} finally {
			vi.restoreAllMocks();
			process.exitCode = originalExitCode ?? 0;
			authStorage.close();
			if (originalNoTitle === undefined) delete Bun.env.PI_NO_TITLE;
			else Bun.env.PI_NO_TITLE = originalNoTitle;
		}
	});
	it("reports an exhausted direct session-index lock without an uncaught startup failure", async () => {
		using tempDir = TempDir.createSync("@gjc-session-index-startup-lock-");
		const authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		const filePath = path.join(tempDir.path(), "sdk", "sessions", "index.jsonl");
		const lockPath = `${filePath}.lock`;
		const lockError = new FileLockAcquireError(
			filePath,
			lockPath,
			2,
			`held by pid 123 (live) since ${new Date().toISOString()}`,
			"acquire_timeout",
			undefined,
			undefined,
			undefined,
			true,
		);
		const stderr: string[] = [];
		vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
			stderr.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
			return true;
		});
		const cleanupSpy = vi.spyOn(postmortem, "cleanup").mockResolvedValue(undefined);
		const originalExitCode = process.exitCode;
		let createAgentSessionCalls = 0;
		try {
			process.exitCode = 0;
			await runRootCommand(rootArgs({ mode: "text", noSession: false }), [], {
				createAgentSession: async () => {
					createAgentSessionCalls++;
					return fakeSessionResult();
				},
				createSessionManager: async () => SessionManager.inMemory(tempDir.path()),
				registerDirectSession: async () => {
					throw lockError;
				},
				discoverAuthStorage: async () => authStorage,
				settings: Settings.isolated({ "marketplace.autoUpdate": "off", "startup.checkUpdate": false }),
				initTheme: async () => {},
				runStartupCredentialAutoImportIfNeeded: async () => undefined,
				suppressProcessExit: false,
			});

			expect(stderr.join("")).toContain("Session index is busy");
			expect(stderr.join("")).toContain(`Lock: ${lockPath}`);
			expect(stderr.join("")).toContain("Code: acquire_timeout");
			expect(stderr.join("")).toContain("Retry in a few seconds");
			expect(process.exitCode).toBe(1);
			expect(createAgentSessionCalls).toBe(0);
			expect(cleanupSpy).toHaveBeenCalledTimes(1);
		} finally {
			vi.restoreAllMocks();
			process.exitCode = originalExitCode ?? 0;
			authStorage.close();
		}
	});
	it("does not label unproven session-index failures as broker contention", async () => {
		const originalExitCode = process.exitCode;
		const stderr: string[] = [];
		vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
			stderr.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
			return true;
		});
		const cleanupSpy = vi.spyOn(postmortem, "cleanup").mockResolvedValue(undefined);
		const scenarios = [
			{
				kind: "access_denied",
				code: "access_denied",
				holder: "held by an unrecognized owner record",
				message: "Session index lock acquisition failed",
				busy: false,
			},
			{
				kind: "sharing_violation",
				code: "sharing_violation",
				holder: "publication failed without an observed holder",
				message: "Session index is busy (validated lock-publication contention)",
				busy: true,
			},
			{
				kind: "dead_holder",
				code: "acquire_timeout",
				holder: "held by pid 123 (dead but not reaped) since 2026-10-13T00:00:00.000Z",
				message: "Session index lock acquisition failed",
				busy: false,
			},
			{
				kind: "unknown_holder",
				code: "acquire_timeout",
				holder: "held by pid 123 (liveness unknown) since 2026-10-13T00:00:00.000Z",
				message: "Session index lock acquisition failed",
				busy: false,
			},
			{
				kind: "malformed_holder",
				code: "acquire_timeout",
				holder: "held by an owner record that never became readable",
				message: "Session index lock acquisition failed",
				busy: false,
			},
			{
				kind: "io_error",
				code: "io_error",
				holder: "",
				message: "Session index lock publication failed",
				busy: false,
			},
			{
				kind: "raw_sharing_violation",
				code: "sharing_violation",
				holder: "",
				message: "Session index lock publication failed",
				busy: false,
			},
			{
				kind: "cleanup_denied",
				code: "EACCES",
				holder: "",
				message: "Session index lock staging cleanup failed",
				busy: false,
			},
		] as const;

		try {
			for (const scenario of scenarios) {
				using tempDir = TempDir.createSync("@gjc-session-index-publication-failure-");
				const authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
				const filePath = path.join(tempDir.path(), "sdk", "sessions", "index.jsonl");
				const lockPath = `${filePath}.lock`;
				const error =
					scenario.kind === "io_error" || scenario.kind === "raw_sharing_violation"
						? Object.assign(new Error(`Failed to publish file lock: ${scenario.code}.`), {
								code: scenario.code,
							})
						: scenario.kind === "cleanup_denied"
							? new FileLockStagingCleanupError(
									lockPath,
									`${lockPath}.pending.test`,
									Object.assign(new Error("staging cleanup denied"), { code: "EACCES" }),
								)
							: new FileLockAcquireError(
									filePath,
									lockPath,
									2,
									scenario.holder,
									"acquire_timeout",
									undefined,
									undefined,
									scenario.kind === "access_denied"
										? "access_denied"
										: scenario.kind === "sharing_violation"
											? "sharing_violation"
											: undefined,
								);
				process.exitCode = 0;
				stderr.length = 0;
				try {
					await runRootCommand(rootArgs({ mode: "text", noSession: false }), [], {
						createAgentSession: async () => fakeSessionResult(),
						createSessionManager: async () => SessionManager.inMemory(tempDir.path()),
						registerDirectSession: async () => {
							throw error;
						},
						discoverAuthStorage: async () => authStorage,
						settings: Settings.isolated({
							"marketplace.autoUpdate": "off",
							"startup.checkUpdate": false,
						}),
						initTheme: async () => {},
						runStartupCredentialAutoImportIfNeeded: async () => undefined,
						suppressProcessExit: false,
					});
					const output = stderr.join("");
					expect(output).toContain(scenario.message);
					const reportedLockPath =
						scenario.kind === "io_error" || scenario.kind === "raw_sharing_violation"
							? path.join(getAgentDir(), "sdk", "sessions", "index.jsonl.lock")
							: lockPath;
					expect(output).toContain(`Lock: ${reportedLockPath}`);
					expect(output).toContain(`Code: ${scenario.code}`);
					if (scenario.busy) {
						expect(output).toContain("Retry in a few seconds");
					} else {
						expect(output).not.toContain("Session index is busy");
						expect(output).not.toContain("Retry in a few seconds");
						expect(output).not.toContain("SDK broker");
					}
					if (scenario.kind === "access_denied") {
						expect(output).toContain(FILE_LOCK_CLOUD_SYNC_HINT);
					} else {
						expect(output).not.toContain("cloud-synced folder");
					}
					expect(process.exitCode).toBe(1);
				} finally {
					authStorage.close();
				}
			}
			expect(cleanupSpy).toHaveBeenCalledTimes(scenarios.length);
		} finally {
			vi.restoreAllMocks();
			process.exitCode = originalExitCode ?? 0;
		}
	}, 15_000);
	it("propagates a session-index lock release failure after registration commits", async () => {
		using tempDir = TempDir.createSync("@gjc-session-index-release-failure-");
		const authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		const originalAgentDir = getAgentDir();
		const originalLifecycleRequestId = process.env.GJC_LIFECYCLE_REQUEST_ID;
		const originalExitCode = process.exitCode;
		const sessionManager = SessionManager.create(
			tempDir.path(),
			SessionManager.explicitDestination(path.join(tempDir.path(), "sessions")),
		);
		const indexPath = path.join(tempDir.path(), "sdk", "sessions", "index.jsonl");
		let failNextRemoval = true;
		FileLockTestHooks.nativeQuarantineBindings = () => ({
			snapshotDirectoryTree,
			exactRemoveDirectoryTree: (lockPath, snapshot, parentIdentity, detachOnly) => {
				if (failNextRemoval) {
					failNextRemoval = false;
					return { ok: false, code: "identity_mismatch" };
				}
				return exactRemoveDirectoryTree(lockPath, snapshot, parentIdentity, detachOnly);
			},
		});
		try {
			setAgentDir(tempDir.path());
			delete process.env.GJC_LIFECYCLE_REQUEST_ID;
			process.exitCode = 0;
			await expect(
				runRootCommand(rootArgs({ mode: "text", noSession: false }), [], {
					createSessionManager: async () => sessionManager,
					discoverAuthStorage: async () => authStorage,
					settings: Settings.isolated({ "marketplace.autoUpdate": "off", "startup.checkUpdate": false }),
					initTheme: async () => {},
					runStartupCredentialAutoImportIfNeeded: async () => undefined,
					suppressProcessExit: true,
				}),
			).rejects.toThrow("Failed to release file lock:");
			expect(await Bun.file(indexPath).text()).toContain('"type":"host_registered"');
			expect(await Bun.file(indexPath).text()).toContain(sessionManager.getSessionId());
			expect(process.exitCode).toBe(0);
			await withFileLock(indexPath, async () => undefined, { retries: 2, retryDelayMs: 1 });
		} finally {
			FileLockTestHooks.nativeQuarantineBindings = undefined;
			setAgentDir(originalAgentDir);
			if (originalLifecycleRequestId === undefined) delete process.env.GJC_LIFECYCLE_REQUEST_ID;
			else process.env.GJC_LIFECYCLE_REQUEST_ID = originalLifecycleRequestId;
			vi.restoreAllMocks();
			process.exitCode = originalExitCode ?? 0;
			authStorage.close();
		}
	});
	it("cleans up noninteractive owners when print mode rejects", async () => {
		using tempDir = TempDir.createSync("@gjc-print-failure-");
		const authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		const originalNoTitle = Bun.env.PI_NO_TITLE;
		const printFailure = new Error("print failed");
		const cleanupSpy = vi.spyOn(postmortem, "cleanup").mockResolvedValue(undefined);
		const quitCalls: number[] = [];
		try {
			await expect(
				runRootCommand(rootArgs({ mode: "text" }), [], {
					createAgentSession: async () => fakeSessionResult(),
					discoverAuthStorage: async () => authStorage,
					settings: Settings.isolated({ "marketplace.autoUpdate": "off", "startup.checkUpdate": false }),
					initTheme: async () => {},
					readPipedInput: async () => undefined,
					runStartupCredentialAutoImportIfNeeded: async () => undefined,
					runPrintMode: async () => {
						throw printFailure;
					},
					quit: async code => {
						quitCalls.push(code);
					},
				}),
			).rejects.toBe(printFailure);
			expect(cleanupSpy).toHaveBeenCalledTimes(1);
			expect(quitCalls).toEqual([]);
		} finally {
			vi.restoreAllMocks();
			authStorage.close();
			if (originalNoTitle === undefined) delete Bun.env.PI_NO_TITLE;
			else Bun.env.PI_NO_TITLE = originalNoTitle;
		}
	});
	it("disposes the interactive session before rethrowing a startup failure", async () => {
		using tempDir = TempDir.createSync("@gjc-interactive-startup-failure-");
		const authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		const startupFailure = new Error("interactive startup failed");
		const sessionResult = fakeSessionResult();
		let disposeCalls = 0;
		sessionResult.session.dispose = async () => {
			await Promise.resolve();
			disposeCalls += 1;
		};

		try {
			await expect(
				runRootCommand(rootArgs(), [], {
					createAgentSession: async () => sessionResult,
					discoverAuthStorage: async () => authStorage,
					settings: Settings.isolated({ "marketplace.autoUpdate": "off", "startup.checkUpdate": false }),
					initTheme: async () => {},
					readPipedInput: async () => undefined,
					stdinIsTTY: true,
					runStartupCredentialAutoImportIfNeeded: async () => undefined,
					getChangelogForDisplay: async () => {
						throw startupFailure;
					},
				}),
			).rejects.toBe(startupFailure);
			expect(disposeCalls).toBe(1);
		} finally {
			authStorage.close();
		}
	});
	it("disposes the interactive session before PI_TIMING=x exits", async () => {
		using tempDir = TempDir.createSync("@gjc-interactive-timing-exit-");
		const authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		const originalTiming = Bun.env.PI_TIMING;
		const timingExit = new Error("timing exit");
		const sessionResult = fakeSessionResult();
		let disposed = false;
		let disposeCalls = 0;
		sessionResult.session.dispose = async () => {
			await Promise.resolve();
			disposed = true;
			disposeCalls += 1;
		};
		const exitSpy = vi.spyOn(process, "exit").mockImplementation((): never => {
			if (!disposed) throw new Error("PI_TIMING=x exited before session disposal");
			throw timingExit;
		});

		try {
			Bun.env.PI_TIMING = "x";
			await expect(
				runRootCommand(rootArgs(), [], {
					createAgentSession: async () => sessionResult,
					discoverAuthStorage: async () => authStorage,
					settings: Settings.isolated({ "marketplace.autoUpdate": "off", "startup.checkUpdate": false }),
					initTheme: async () => {},
					readPipedInput: async () => undefined,
					stdinIsTTY: true,
					runStartupCredentialAutoImportIfNeeded: async () => undefined,
					getChangelogForDisplay: async () => undefined,
				}),
			).rejects.toBe(timingExit);
			expect(exitSpy).toHaveBeenCalledWith(0);
			expect(disposeCalls).toBe(1);
		} finally {
			exitSpy.mockRestore();
			if (originalTiming === undefined) delete Bun.env.PI_TIMING;
			else Bun.env.PI_TIMING = originalTiming;
			authStorage.close();
		}
	});

	it("runs the real root and interactive-mode path without awaiting the version check", async () => {
		using tempDir = TempDir.createSync("@gjc-startup-interactive-");
		const authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		const versionCheck = Promise.withResolvers<string | undefined>();
		const changelogReached = Promise.withResolvers<void>();
		const releaseChangelog = Promise.withResolvers<void>();
		const initReached = Promise.withResolvers<void>();
		const releaseInit = Promise.withResolvers<void>();
		const notified = Promise.withResolvers<void>();
		const stop = new Error("stop interactive harness");
		const events: string[] = [];
		try {
			const root = runRootCommand(rootArgs(), [], {
				createAgentSession: async () => fakeSessionResult(),
				discoverAuthStorage: async () => authStorage,
				settings: Settings.isolated({ "marketplace.autoUpdate": "off", "startup.checkUpdate": true }),
				startupUpdate: {
					check: async () => {
						events.push("check-start");
						return await versionCheck.promise;
					},
				},
				initTheme: async () => {},
				readPipedInput: async () => undefined,
				stdinIsTTY: true,
				runStartupCredentialAutoImportIfNeeded: async () => undefined,
				getChangelogForDisplay: async () => {
					events.push("changelog-start");
					changelogReached.resolve();
					await releaseChangelog.promise;
					return undefined;
				},
				createInteractiveMode: () =>
					({
						init: async () => {
							events.push("mode-init");
							initReached.resolve();
							await releaseInit.promise;
						},
						showNewVersionNotification: (version: string) => {
							events.push(`notify:${version}`);
							notified.resolve();
						},
						renderInitialMessages: () => {},
						getUserInput: async () => {
							events.push("user-input");
							throw stop;
						},
					}) as unknown as InteractiveMode,
			});

			await changelogReached.promise;
			expect(events).toEqual(["check-start", "changelog-start"]);
			releaseChangelog.resolve();
			await initReached.promise;
			versionCheck.resolve("999.0.0");
			await Bun.sleep(0);
			expect(events).toEqual(["check-start", "changelog-start", "mode-init"]);

			releaseInit.resolve();
			await expect(root).rejects.toBe(stop);
			await notified.promise;
			expect(events).toEqual(["check-start", "changelog-start", "mode-init", "notify:999.0.0", "user-input"]);
		} finally {
			authStorage.close();
		}
	}, 15_000);

	it("keeps real interactive startup disabled and rejected checks non-blocking", async () => {
		for (const testCase of [
			{ enabled: false, check: async () => "999.0.0" },
			{ enabled: true, check: async () => await Promise.reject(new Error("registry unavailable")) },
		]) {
			using tempDir = TempDir.createSync("@gjc-startup-disabled-");
			const authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
			const stop = new Error("stop interactive harness");
			let checks = 0;
			let notifications = 0;
			try {
				await expect(
					runRootCommand(rootArgs(), [], {
						createAgentSession: async () => fakeSessionResult(),
						discoverAuthStorage: async () => authStorage,
						settings: Settings.isolated({
							"marketplace.autoUpdate": "off",
							"startup.checkUpdate": testCase.enabled,
						}),
						startupUpdate: {
							check: async () => {
								checks += 1;
								return await testCase.check();
							},
						},
						initTheme: async () => {},
						readPipedInput: async () => undefined,
						stdinIsTTY: true,
						runStartupCredentialAutoImportIfNeeded: async () => undefined,
						getChangelogForDisplay: async () => undefined,
						createInteractiveMode: () =>
							({
								init: async () => {},
								showNewVersionNotification: () => {
									notifications += 1;
								},
								renderInitialMessages: () => {},
								getUserInput: async () => {
									throw stop;
								},
							}) as unknown as InteractiveMode,
					}),
				).rejects.toBe(stop);
				await Bun.sleep(0);
				expect(checks).toBe(testCase.enabled ? 1 : 0);
				expect(notifications).toBe(0);
			} finally {
				authStorage.close();
			}
		}
	}, 15_000);
	it("seeds the automatic title from startup messages but not from dispatched skill invocations or handled extension commands", async () => {
		using tempDir = TempDir.createSync("@gjc-startup-title-");
		const authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		const stop = new Error("stop startup title harness");
		const result = fakeSessionResult();
		const prompted: string[] = [];
		const events: string[] = [];
		Object.assign(result.session, {
			prompt: async (text: string) => {
				events.push(`prompt:${text}`);
				prompted.push(text);
			},
			// Only `demo` is a loaded skill; `/skill:missing` is submitted as ordinary text.
			resolvePromptSkillInvocation: (text: string) =>
				text.startsWith("/skill:demo") ? { skill: { name: "demo" }, args: "go" } : undefined,
			// `/ext-cmd` is an extension command handled locally by `prompt`.
			isLocallyHandledSlashCommand: (text: string) => text.startsWith("/ext-cmd"),
		});
		try {
			await expect(
				runRootCommand(
					rootArgs({ messages: ["/skill:demo go", "/ext-cmd token=secret", "/skill:missing go"] }),
					[],
					{
						createAgentSession: async () => result,
						discoverAuthStorage: async () => authStorage,
						settings: Settings.isolated({ "marketplace.autoUpdate": "off", "startup.checkUpdate": false }),
						initTheme: async () => {},
						readPipedInput: async () => undefined,
						stdinIsTTY: true,
						runStartupCredentialAutoImportIfNeeded: async () => undefined,
						getChangelogForDisplay: async () => undefined,
						createInteractiveMode: () =>
							({
								init: async () => {},
								showNewVersionNotification: () => {},
								renderInitialMessages: () => {},
								showError: (message: string) => {
									throw new Error(message);
								},
								maybeGenerateSessionTitle: (text: string) => {
									events.push(`title:${text}`);
								},
								getUserInput: async () => {
									throw stop;
								},
							}) as unknown as InteractiveMode,
					},
				),
			).rejects.toBe(stop);
			expect(prompted).toEqual(["/skill:demo go", "/ext-cmd token=secret", "/skill:missing go"]);
			expect(events).toEqual([
				"prompt:/skill:demo go",
				"prompt:/ext-cmd token=secret",
				"title:/skill:missing go",
				"prompt:/skill:missing go",
			]);
		} finally {
			authStorage.close();
		}
	});

	it("reaches login recovery before a credentialless default profile can abort startup", async () => {
		using tempDir = TempDir.createSync("@gjc-auth-bootstrap-");
		const authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		const stop = new Error("stop auth bootstrap harness");
		const parsed = parseArgs(["login", "openai-codex"]);
		const settings = Settings.isolated({
			"marketplace.autoUpdate": "off",
			"startup.checkUpdate": false,
			"modelProfile.default": "codex-medium",
		});
		let initialized = false;

		try {
			await expect(
				runRootCommand(parsed, [], {
					createAgentSession: async () => fakeSessionResult(),
					createSessionManager: async () => SessionManager.inMemory(tempDir.path()),
					discoverAuthStorage: async () => authStorage,
					settings,
					initTheme: async () => {},
					readPipedInput: async () => undefined,
					stdinIsTTY: true,
					runStartupCredentialAutoImportIfNeeded: async () => undefined,
					getChangelogForDisplay: async () => undefined,
					createInteractiveMode: () =>
						({
							init: async () => {
								initialized = true;
							},
							showNewVersionNotification: () => {},
							renderInitialMessages: () => {},
							editor: { setText: () => {} },
							showOAuthSelector: async (mode: string, provider?: string) => {
								expect(mode).toBe("login");
								expect(provider).toBe("openai-codex");
							},
							handleBackgroundCommand: () => {},
							showError: () => {},
							getUserInput: async () => {
								throw stop;
							},
						}) as unknown as InteractiveMode,
				}),
			).rejects.toBe(stop);
			expect(initialized).toBe(true);
			expect(parsed.messages).toEqual(["/login openai-codex"]);
			expect(parsed.authBootstrap).toBe(true);
			expect(settings.get("modelProfile.default")).toBe("codex-medium");
		} finally {
			authStorage.close();
		}
	});
	it("keeps credential validation active for noninteractive login-shaped input", async () => {
		using tempDir = TempDir.createSync("@gjc-auth-bootstrap-text-");
		const authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		const settings = Settings.isolated({
			"marketplace.autoUpdate": "off",
			"startup.checkUpdate": false,
			"modelProfile.default": "codex-medium",
		});
		const parsed = parseArgs(["--mode", "text", "login", "openai-codex"]);
		const originalAgentDir = getAgentDir();
		let printModeStarted = false;
		const exit = new Error("exit 1");
		const exitSpy = vi.spyOn(process, "exit").mockImplementation((): never => {
			throw exit;
		});
		const getApiKeySpy = vi.spyOn(AuthStorage.prototype, "getApiKey").mockResolvedValue(undefined);
		const stderr: string[] = [];
		const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
			stderr.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
			return true;
		});

		try {
			// Installed profiles can override the built-in profile's display label.
			setAgentDir(tempDir.path());
			await expect(
				runRootCommand(parsed, [], {
					createAgentSession: async () => fakeSessionResult(),
					createSessionManager: async () => SessionManager.inMemory(tempDir.path()),
					discoverAuthStorage: async () => authStorage,
					settings,
					initTheme: async () => {},
					readPipedInput: async () => undefined,
					runStartupCredentialAutoImportIfNeeded: async () => undefined,
					runPrintMode: async () => {
						printModeStarted = true;
					},
				}),
			).rejects.toBe(exit);
			expect(exitSpy).toHaveBeenCalledWith(1);
			expect(printModeStarted).toBe(false);
			expect(settings.get("modelProfile.default")).toBe("codex-medium");
			expect(stderr.join("")).toContain(
				'Model profile "codex-medium" requires credentials for: openai-codex. Run /login and configure the missing provider(s), then retry.',
			);
			expect(getApiKeySpy.mock.calls.map(call => [call[0], call[1]])).toContainEqual([
				"openai-codex",
				FAKE_SESSION_ID,
			]);
		} finally {
			setAgentDir(originalAgentDir);
			stderrSpy.mockRestore();
			getApiKeySpy.mockRestore();
			exitSpy.mockRestore();
			authStorage.close();
		}
	});
	it("keeps updater and default-installer APIs outside startup wiring", async () => {
		const source = await Bun.file(new URL("../src/main.ts", import.meta.url)).text();

		expect(source).not.toMatch(/["']\.\/cli\/update-cli["']/);
		expect(source).not.toMatch(/["']\.\/defaults\/gjc-defaults["']/);
		expect(source).toContain("startupUpdate.startBeforeInteractiveInitialization()");
		expect(source).toContain("startupUpdate.attachAfterInteractiveInitialization");
	});

	it("routes the startup check through the configured update channel", async () => {
		const source = await Bun.file(new URL("../src/main.ts", import.meta.url)).text();

		// The channel comes from the config-layer primitives (never the updater
		// module) and is resolved machine-locally: the global layer only, so a
		// project `.gjc/config.yml` startup.updateChannel override can never pick
		// the release channel, and a nightly notification is always satisfiable
		// by the default `gjc update` invocation.
		expect(source).toContain('from "./config/update-channel"');
		expect(source).toContain("resolveMachineLocalUpdateChannel(settingsInstance)");
		expect(source).not.toContain('settingsInstance.get("startup.updateChannel")');

		expect(resolveMachineLocalUpdateChannel(Settings.isolated({}))).toBe("stable");
		expect(resolveMachineLocalUpdateChannel(Settings.isolated({ "startup.updateChannel": "nightly" }))).toBe(
			"nightly",
		);

		const settings = Settings.isolated({});
		expect(settings.get("startup.updateChannel")).toBe("stable");
		const nightly = Settings.isolated({ "startup.updateChannel": "nightly" });
		expect(nightly.get("startup.updateChannel")).toBe("nightly");

		// The settings menu (interaction tab) exposes the channel submenu with both options.
		const menuEntry = getSettingsForTab("interaction").find(def => def.path === "startup.updateChannel");
		expect(menuEntry).toBeDefined();
		expect(menuEntry?.type).toBe("submenu");
		if (menuEntry?.type === "submenu") {
			expect(menuEntry.options.map(option => option.value)).toEqual(["stable", "nightly"]);
		}
	});
});
