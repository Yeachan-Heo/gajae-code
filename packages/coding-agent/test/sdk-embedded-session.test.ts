import { afterEach, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { getBundledModel } from "@gajae-code/ai";
import { FileLockAcquireStatus, FileLockProbeState, probeFileLock, tryAcquireFileLock } from "@gajae-code/natives";
import { getTerminalSessionsDir, resetAgentDirFromEnvironment, setAgentDir } from "@gajae-code/utils";
import { YAML } from "bun";
import { ModelRegistry } from "../src/config/model-registry";
import { resetSettingsForTest, Settings } from "../src/config/settings";
import * as lifecyclePlugins from "../src/extensibility/gjc-plugins/lifecycle";
import * as pluginAdapters from "../src/extensibility/gjc-plugins/runtime-adapters";
import { AgentRegistry } from "../src/registry/agent-registry";
import {
	type CreateAgentSessionOptions,
	type CreateAgentSessionResult,
	createAgentSession,
	createEmbeddedAgentSession,
	type EmbeddedAgentSessionOptions,
	type EmbeddedSessionInitializationError,
	SessionHeldError,
} from "../src/sdk";
import * as sessionRuntime from "../src/sdk/host/session-runtime";
import { InheritedContextGate } from "../src/sdk/inherited-context";
import { AuthStorage } from "../src/session/auth-storage";
import { primaryControlSurfaceFor, setPrimaryControlSurface } from "../src/session/primary-control-surface";
import { CONFINEMENT_UNSUPPORTED_ERROR, isConfinementSupported } from "../src/session/session-confinement";
import { SessionManager, SessionManagerTestHooks } from "../src/session/session-manager";
import {
	resetSessionOwnershipForTests,
	type SessionOwnerLockBackend,
	SessionOwnershipTestHooks,
	sessionOwnerKey,
} from "../src/session/session-ownership";
import { resetSessionOwnershipModeForTests } from "../src/session/session-ownership-mode";

const confinedTest = test.skipIf(!isConfinementSupported());
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	while (cleanups.length) await cleanups.pop()?.();
});

async function workspace() {
	const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "gjc-embedded-session-")));
	cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
	const agentDir = path.join(root, "agent");
	const cwd = path.join(root, "project");
	await Promise.all([agentDir, cwd].map(directory => fs.mkdir(directory, { recursive: true })));
	return { root, agentDir, cwd };
}

test("trusted embedded roots can share IRC without taking ownership of the registry", async () => {
	const { cwd, agentDir, root } = await workspace();
	const registry = new AgentRegistry();
	const authStorage = await AuthStorage.create(path.join(root, "auth.db"));
	cleanups.push(async () => authStorage.close());
	const open = async (agentId: string, agentRegistry?: AgentRegistry) => {
		const embedded = await createEmbeddedAgentSession({
			cwd,
			agentDir,
			agentId,
			agentRegistry,
			authStorage,
			storage: { persist: false },
			systemPrompt: ["Trusted prompt"],
			trustedPromptOnly: true,
			disableExtensionDiscovery: true,
			enableMCP: false,
			enableLsp: false,
			slashCommands: [],
		});
		cleanups.push(async () => {
			await embedded.session.dispose();
			await embedded.releaseResources();
		});
		return embedded;
	};
	const first = await open("root-one", registry);
	const second = await open("root-two", registry);
	await open("isolated");
	expect(registry.listVisibleTo("root-one").map(ref => ref.id)).toEqual(["root-two"]);
	expect(registry.get("root-two")?.session).toBe(second.session);
	expect(AgentRegistry.global().get("isolated")).toBeUndefined();
	await first.session.dispose();
	await first.releaseResources();
	expect(registry.get("root-one")).toBeUndefined();
	expect(registry.get("root-two")?.session).toBe(second.session);
});

function stubManager(options: {
	cwd: string;
	sessionDir?: string;
	sessionFile?: string;
	closeError?: unknown;
	closeFailures?: number;
	confined?: boolean;
	sessionId?: () => string;
	identityGeneration?: () => number;
}) {
	let closeCalls = 0;
	let remainingCloseFailures = options.closeFailures ?? (options.closeError === undefined ? 0 : Infinity);
	const manager = {
		getCwd: () => options.cwd,
		getSessionDir: () => options.sessionDir ?? path.dirname(options.cwd),
		getSessionFile: () => options.sessionFile,
		isFilesystemConfined: () => options.confined === true,
		getArtifactsDir: () => null,
		isManagedDestination: () => false,
		getManagedLegacyLocalMigrationSource: () => null,
		getSessionId: () => options.sessionId?.() ?? "session-id",
		getSessionIdentityGeneration: () => options.identityGeneration?.() ?? 0,
		buildSessionContext: () => ({ configuredModelChains: {}, models: {} }),
		close: async () => {
			closeCalls++;
			if (remainingCloseFailures > 0) {
				remainingCloseFailures--;
				throw options.closeError;
			}
		},
	};
	return { manager: manager as unknown as SessionManager, closeCalls: () => closeCalls };
}

interface StubLifecycle {
	generation: number;
	transitioning: boolean;
	disposed: boolean;
}

function stubResult(options: {
	manager: SessionManager;
	lifecycle?: StubLifecycle;
	setSlashCommandsError?: unknown;
	dispose?: () => Promise<void>;
	awaitDispose?: () => Promise<void>;
	canReleaseAfterDisposeFailure?: (error: unknown) => boolean;
	extensionRunner?: unknown;
	settings?: unknown;
	profiles?: ReadonlyMap<string, unknown>;
	agent?: { hasQueuedMessages: () => boolean };
	branch?: (entryId: string) => Promise<{ selectedText: string; cancelled: boolean }>;
}) {
	const lifecycle = options.lifecycle ?? { generation: 0, transitioning: false, disposed: false };
	const profiles = options.profiles ?? new Map<string, unknown>();
	const calls = {
		setSlashCommands: [] as unknown[],
		dispose: 0,
		awaitDispose: 0,
		refresh: [] as Array<[string, string | undefined]>,
		toolUI: [] as Array<[unknown, boolean]>,
		profiles: [] as string[],
		branches: [] as string[],
	};
	const session = {
		sessionLifecycle: lifecycle,
		extensionRunner: options.extensionRunner,
		sessionManager: options.manager,
		sessionId: "session-id",
		credentialSessionId: "credential-session-id",
		sessionFile: undefined,
		settings: options.settings,
		agent: options.agent ?? { hasQueuedMessages: () => false },
		isRevisionControlBusy: false,
		isAwaitingIdle: false,
		isCompacting: false,
		isBashRunning: false,
		hasPendingBashMessages: false,
		hasPendingPythonMessages: false,
		queuedMessageCount: 0,
		modelRegistry: {
			refresh: async (strategy: string, credentialSessionId?: string) => {
				calls.refresh.push([strategy, credentialSessionId]);
			},
			getModelProfiles: () => profiles,
			getAll: () => [],
			getError: () => undefined,
		},
		branch: async (entryId: string) => {
			calls.branches.push(entryId);
			if (!options.branch) throw new Error("Unexpected branch");
			return options.branch(entryId);
		},
		setSlashCommands: (commands: unknown) => {
			calls.setSlashCommands.push(commands);
			if (options.setSlashCommandsError !== undefined) throw options.setSlashCommandsError;
		},
		dispose: async () => {
			calls.dispose++;
			await options.dispose?.();
		},
		awaitDisposeCompletion: async () => {
			calls.awaitDispose++;
			await options.awaitDispose?.();
		},
		canReleaseDependenciesAfterDisposeFailure: (error: unknown) =>
			options.canReleaseAfterDisposeFailure?.(error) ?? false,
		subscribeSessionIdentityChanges: () => () => {},
		registerToolSessionTransitionCleanup: () => () => {},
		registerToolSessionCleanup: () => () => {},
		getUserModelSelectionRevision: () => 0,
		getActiveModelProfile: () => calls.profiles.at(-1),
		setDefaultModelProfileForControl: async (name: string) => {
			calls.profiles.push(name);
			return { id: name };
		},
	};
	const result = {
		session,
		extensionsResult: {},
		setToolUIContext: (uiContext: unknown, hasUI: boolean) => {
			calls.toolUI.push([uiContext, hasUI]);
		},
		eventBus: {},
	};
	return { result: result as unknown as CreateAgentSessionResult, calls, lifecycle, session };
}

function openStub(
	base: { cwd: string; agentDir: string },
	manager: SessionManager,
	stub: ReturnType<typeof stubResult>,
	extra: Partial<EmbeddedAgentSessionOptions> = {},
) {
	return createEmbeddedAgentSession({
		cwd: base.cwd,
		agentDir: base.agentDir,
		storage: { manager },
		slashCommands: [],
		createSession: async () => stub.result,
		...extra,
	});
}

async function writeOwnershipMode(agentDir: string, mode: "off" | "observe" | "enforce") {
	await fs.mkdir(agentDir, { recursive: true });
	await Bun.write(path.join(agentDir, "config.yml"), YAML.stringify({ session: { ownership: { mode } } }));
}

function heldElsewhere(...heldIds: string[]): SessionOwnerLockBackend {
	const held = (sidecar: string) => heldIds.some(id => path.basename(sidecar).startsWith(`${sessionOwnerKey(id)}.`));
	return {
		tryAcquire: (sidecar, timeoutMs) =>
			held(sidecar)
				? Promise.resolve({ status: FileLockAcquireStatus.Held })
				: tryAcquireFileLock(sidecar, timeoutMs),
		probe: (sidecar, timeoutMs) =>
			held(sidecar) ? Promise.resolve({ state: FileLockProbeState.Held }) : probeFileLock(sidecar, timeoutMs),
	};
}

async function seedTranscript(cwd: string) {
	const directory = path.join(cwd, "transcripts");
	await fs.mkdir(directory, { recursive: true });
	const manager = SessionManager.create(cwd, directory, undefined, "exempt");
	manager.appendMessage({ role: "user", content: "hello", timestamp: Date.now() });
	await manager.ensureOnDisk();
	await manager.flush();
	const file = manager.getSessionFile();
	const id = manager.getSessionId();
	await manager.close();
	if (!file) throw new Error("Missing transcript file");
	return { directory, file, id };
}

async function seedConfinedTranscript(cwd: string, directory: string) {
	await fs.mkdir(directory, { recursive: true });
	const manager = SessionManager.create(cwd, SessionManager.explicitDestination(directory), undefined, "exempt", true);
	manager.appendMessage({ role: "user", content: "hello", timestamp: Date.now() });
	await manager.ensureOnDisk();
	await manager.flush();
	const file = manager.getSessionFile();
	const id = manager.getSessionId();
	await manager.close();
	if (!file) throw new Error("Missing transcript file");
	return { directory, file, id };
}

function guardPreflightSideEffects() {
	const load = vi.spyOn(Settings, "loadForScope").mockImplementation(async () => {
		throw new Error("Settings loaded before confinement admission");
	});
	const refresh = vi.spyOn(ModelRegistry.prototype, "refresh").mockResolvedValue(undefined);
	const refreshProvider = vi.spyOn(ModelRegistry.prototype, "refreshProvider").mockResolvedValue(undefined);
	cleanups.push(async () => {
		load.mockRestore();
		refresh.mockRestore();
		refreshProvider.mockRestore();
	});
	return { load, refresh, refreshProvider };
}

async function configureOwnershipScopes(options: {
	root: string;
	cwd: string;
	processMode: "off" | "observe" | "enforce";
}) {
	const processAgentDir = path.join(options.root, "process-agent");
	await writeOwnershipMode(processAgentDir, options.processMode);
	const previousHome = SessionOwnershipTestHooks.homeOverride;
	const previousOverride = process.env.GJC_SESSION_OWNERSHIP;
	const home = path.join(options.root, "ownership-home");
	await fs.mkdir(home, { recursive: true, mode: 0o700 });
	SessionOwnershipTestHooks.homeOverride = home;
	delete process.env.GJC_SESSION_OWNERSHIP;
	resetSessionOwnershipModeForTests();
	resetSessionOwnershipForTests();
	await Settings.init({ cwd: options.cwd, agentDir: processAgentDir });
	cleanups.push(async () => {
		delete SessionOwnershipTestHooks.lockBackend;
		SessionOwnershipTestHooks.homeOverride = previousHome;
		resetSessionOwnershipForTests();
		resetSessionOwnershipModeForTests();
		if (previousOverride === undefined) delete process.env.GJC_SESSION_OWNERSHIP;
		else process.env.GJC_SESSION_OWNERSHIP = previousOverride;
		resetSettingsForTest();
	});
}

function trackSettingsClose(options: CreateAgentSessionOptions): () => number {
	const settings = options.settings;
	if (!settings) throw new Error("Missing scoped settings");
	let calls = 0;
	const close = settings.close.bind(settings);
	settings.close = async () => {
		calls++;
		await close();
	};
	return () => calls;
}

const failureOf = (promise: Promise<unknown>): Promise<unknown> =>
	promise.then(
		() => undefined,
		(failure: unknown) => failure,
	);

const stopped = new Error("stopped after session construction");

test("the primary control surface reaches the session factory and defaults to sdk", async () => {
	const { agentDir, cwd } = await workspace();
	const surfaces: string[] = [];
	const createSession = async (options: CreateAgentSessionOptions): Promise<CreateAgentSessionResult> => {
		surfaces.push(primaryControlSurfaceFor(options));
		throw stopped;
	};
	for (const primaryControlSurface of ["cli", undefined] as const) {
		const { manager } = stubManager({ cwd });
		await expect(
			createEmbeddedAgentSession({
				cwd,
				agentDir,
				storage: { manager },
				...(primaryControlSurface ? { primaryControlSurface } : {}),
				createSession,
			}),
		).rejects.toBe(stopped);
	}
	expect(surfaces).toEqual(["cli", "sdk"]);
});

test("persist:false constructs an in-memory session manager", async () => {
	const { agentDir, cwd } = await workspace();
	let manager: SessionManager | undefined;
	const createSession = async (options: CreateAgentSessionOptions): Promise<CreateAgentSessionResult> => {
		manager = options.sessionManager;
		throw stopped;
	};
	await expect(createEmbeddedAgentSession({ cwd, agentDir, storage: { persist: false }, createSession })).rejects.toBe(
		stopped,
	);
	expect(manager?.getSessionFile()).toBeUndefined();
	expect(manager?.getCwd()).toBe(cwd);
});

test("a transcript recorded for another project is refused before construction and its writer is closed", async () => {
	const { root, agentDir, cwd } = await workspace();
	const other = path.join(root, "other-project");
	await fs.mkdir(other, { recursive: true });
	const { manager, closeCalls } = stubManager({ cwd: other });
	const load = vi.spyOn(Settings, "loadForScope");
	cleanups.push(async () => load.mockRestore());
	let constructed = false;
	await expect(
		createEmbeddedAgentSession({
			cwd,
			agentDir,
			storage: { manager },
			createSession: async () => {
				constructed = true;
				throw stopped;
			},
		}),
	).rejects.toThrow("Session project does not match catalog");
	expect(load).not.toHaveBeenCalled();
	expect(constructed).toBe(false);
	expect(closeCalls()).toBe(1);
});

test("a missing explicit transcript is created under the requested cwd", async () => {
	const { root, agentDir, cwd } = await workspace();
	const directory = path.join(root, "explicit-transcripts");
	const file = path.join(directory, "missing-session.jsonl");
	let constructed = 0;
	const createSession = async (): Promise<CreateAgentSessionResult> => {
		constructed++;
		throw stopped;
	};
	await expect(
		createEmbeddedAgentSession({ cwd, agentDir, storage: { directory, file }, createSession }),
	).rejects.toBe(stopped);
	const header = JSON.parse((await Bun.file(file).text()).split("\n")[0] ?? "{}");
	expect(header.type).toBe("session");
	expect(header.cwd).toBe(cwd);
	expect(constructed).toBe(1);
	// The created transcript records the requested project, so reopening it succeeds.
	await expect(
		createEmbeddedAgentSession({ cwd, agentDir, storage: { directory, file }, createSession }),
	).rejects.toBe(stopped);
	expect(constructed).toBe(2);
});

test("a missing inherited credential row closes discovered auth storage but not caller settings", async () => {
	const { agentDir, cwd } = await workspace();
	const settings = Settings.isolated();
	// Inherited discovery constructs the row-scoped store directly, not via AuthStorage.create.
	using requireRow = vi.spyOn(AuthStorage.prototype, "requirePersistedCredentials");
	using closeStorage = vi.spyOn(AuthStorage.prototype, "close");
	using closeSettings = vi.spyOn(settings, "close");
	cleanups.push(async () => {
		await settings.close();
	});
	const modelPattern = "openai/gpt-4o";
	const inheritedContext = new InheritedContextGate(
		"key",
		{ childId: "child", leaseId: "lease", grantEpoch: "epoch", credentialRowId: 1, enableMcpAutoload: false },
		agentDir,
		modelPattern,
	);
	await expect(
		createAgentSession({
			cwd,
			agentDir,
			settings,
			modelPattern,
			inheritedContext,
			startupAuthConfig: {
				broker: null,
				credentialStoreIdentity: "local-test",
				credentialRankingMode: "balanced",
				credentialPins: {},
				credentialPreferences: {},
			},
		}),
	).rejects.toThrow("Hosted children require the parent's persisted credential row.");
	expect(requireRow).toHaveBeenCalledWith("openai", 1);
	expect(closeStorage).toHaveBeenCalledTimes(1);
	expect(closeStorage.mock.contexts[0]).toBe(requireRow.mock.contexts[0]);
	expect(closeSettings).not.toHaveBeenCalled();
});

test("a confined manager disables project settings while an unconfined manager keeps them", async () => {
	const { agentDir, cwd } = await workspace();
	await fs.mkdir(path.join(cwd, ".gjc"), { recursive: true });
	await Bun.write(path.join(cwd, ".gjc", "config.yml"), YAML.stringify({ task: { isolation: { mode: "apfs" } } }));
	const observed: string[] = [];
	const createSession = async (options: CreateAgentSessionOptions): Promise<CreateAgentSessionResult> => {
		observed.push(options.settings?.get("task.isolation.mode") ?? "");
		throw stopped;
	};
	for (const confined of isConfinementSupported() ? [true, false] : [false]) {
		const manager = SessionManager.create(
			cwd,
			path.join(cwd, ...(confined ? [".gjc", "confined-transcripts"] : ["unconfined-transcripts"])),
			undefined,
			"exempt",
			confined,
		);
		await expect(createEmbeddedAgentSession({ cwd, agentDir, storage: { manager }, createSession })).rejects.toBe(
			stopped,
		);
	}
	expect(observed).toEqual(isConfinementSupported() ? ["none", "apfs"] : ["apfs"]);
});

test("a confined manager with an agent directory inside its root is refused before settings or provider side effects and closes", async () => {
	const { root, cwd } = await workspace();
	const confinedAgentDir = path.join(cwd, "agent");
	await fs.mkdir(confinedAgentDir, { recursive: true });
	const sessionDir = path.join(root, "confined-transcripts");
	const { manager, closeCalls } = stubManager({
		cwd,
		confined: true,
		sessionDir,
		sessionFile: path.join(sessionDir, "session.jsonl"),
	});
	const authStorage = await AuthStorage.create(path.join(root, "auth.db"));
	cleanups.push(async () => authStorage.close());
	const sideEffects = guardPreflightSideEffects();
	let constructed = false;
	await expect(
		createEmbeddedAgentSession({
			cwd,
			agentDir: confinedAgentDir,
			storage: { manager },
			authStorage,
			createSession: async () => {
				constructed = true;
				throw stopped;
			},
		}),
	).rejects.toThrow(
		isConfinementSupported() ? "--confine refused: the agent directory" : CONFINEMENT_UNSUPPORTED_ERROR,
	);
	expect(sideEffects.load).not.toHaveBeenCalled();
	expect(sideEffects.refresh).not.toHaveBeenCalled();
	expect(sideEffects.refreshProvider).not.toHaveBeenCalled();
	expect(constructed).toBe(false);
	expect(closeCalls()).toBe(1);
});

test("a confined manager rejects a PATH inside its root before settings or provider side effects and closes", async () => {
	const { root, agentDir, cwd } = await workspace();
	const sessionDir = path.join(root, "confined-transcripts");
	const { manager, closeCalls } = stubManager({ cwd, confined: true, sessionDir });
	const authStorage = await AuthStorage.create(path.join(root, "auth.db"));
	cleanups.push(async () => authStorage.close());
	const sideEffects = guardPreflightSideEffects();
	const previousPath = process.env.PATH;
	let constructed = false;
	try {
		process.env.PATH = `${path.join(cwd, "bin")}${path.delimiter}${previousPath ?? ""}`;
		await expect(
			createEmbeddedAgentSession({
				cwd,
				agentDir,
				storage: { manager },
				authStorage,
				createSession: async () => {
					constructed = true;
					throw stopped;
				},
			}),
		).rejects.toThrow(isConfinementSupported() ? "--confine refused: the PATH entry" : CONFINEMENT_UNSUPPORTED_ERROR);
	} finally {
		if (previousPath === undefined) delete process.env.PATH;
		else process.env.PATH = previousPath;
	}
	expect(sideEffects.load).not.toHaveBeenCalled();
	expect(sideEffects.refresh).not.toHaveBeenCalled();
	expect(sideEffects.refreshProvider).not.toHaveBeenCalled();
	expect(constructed).toBe(false);
	expect(closeCalls()).toBe(1);
});

confinedTest(
	"a confined transcript resume with an agent directory inside its recorded root is refused before settings or provider side effects",
	async () => {
		const { root, cwd } = await workspace();
		const seeded = await seedConfinedTranscript(cwd, path.join(root, "confined-transcripts"));
		const confinedAgentDir = path.join(cwd, "agent");
		await fs.mkdir(confinedAgentDir, { recursive: true });
		const authStorage = await AuthStorage.create(path.join(root, "auth.db"));
		cleanups.push(async () => authStorage.close());
		const sideEffects = guardPreflightSideEffects();
		let constructed = false;
		await expect(
			createEmbeddedAgentSession({
				cwd,
				agentDir: confinedAgentDir,
				storage: { directory: seeded.directory, file: seeded.file },
				authStorage,
				createSession: async () => {
					constructed = true;
					throw stopped;
				},
			}),
		).rejects.toThrow("--confine refused: the agent directory");
		expect(sideEffects.load).not.toHaveBeenCalled();
		expect(sideEffects.refresh).not.toHaveBeenCalled();
		expect(sideEffects.refreshProvider).not.toHaveBeenCalled();
		expect(constructed).toBe(false);
	},
);

confinedTest(
	"a confined transcript resume rejects a PATH inside its recorded root before settings or provider side effects",
	async () => {
		const { root, agentDir, cwd } = await workspace();
		const seeded = await seedConfinedTranscript(cwd, path.join(root, "confined-transcripts"));
		const authStorage = await AuthStorage.create(path.join(root, "auth.db"));
		cleanups.push(async () => authStorage.close());
		const sideEffects = guardPreflightSideEffects();
		const previousPath = process.env.PATH;
		let constructed = false;
		try {
			process.env.PATH = `${path.join(cwd, "bin")}${path.delimiter}${previousPath ?? ""}`;
			await expect(
				createEmbeddedAgentSession({
					cwd,
					agentDir,
					storage: { directory: seeded.directory, file: seeded.file },
					authStorage,
					createSession: async () => {
						constructed = true;
						throw stopped;
					},
				}),
			).rejects.toThrow("--confine refused: the PATH entry");
		} finally {
			if (previousPath === undefined) delete process.env.PATH;
			else process.env.PATH = previousPath;
		}
		expect(sideEffects.load).not.toHaveBeenCalled();
		expect(sideEffects.refresh).not.toHaveBeenCalled();
		expect(sideEffects.refreshProvider).not.toHaveBeenCalled();
		expect(constructed).toBe(false);
	},
);

test("a failed construction closes the manager and releases settings even when the close fails", async () => {
	const { agentDir, cwd } = await workspace();
	const initError = new Error("session construction failed");
	const closeError = new Error("manager close failed");
	const { manager, closeCalls } = stubManager({ cwd, closeError });
	let settingsCloseCalls = () => 0;
	const createSession = async (options: CreateAgentSessionOptions): Promise<CreateAgentSessionResult> => {
		settingsCloseCalls = trackSettingsClose(options);
		throw initError;
	};
	const error = await failureOf(createEmbeddedAgentSession({ cwd, agentDir, storage: { manager }, createSession }));
	expect(error).toBeInstanceOf(AggregateError);
	expect((error as AggregateError).errors).toEqual([initError, closeError]);
	expect(closeCalls()).toBe(1);
	expect(settingsCloseCalls()).toBe(1);
});

test("an initialization failure disposes the constructed session and releases scoped settings", async () => {
	const { agentDir, cwd } = await workspace();
	const initError = new Error("slash command initialization failed");
	const { manager } = stubManager({ cwd });
	let settingsCloseCalls = () => 0;
	let stub: ReturnType<typeof stubResult> | undefined;
	const createSession = async (options: CreateAgentSessionOptions): Promise<CreateAgentSessionResult> => {
		settingsCloseCalls = trackSettingsClose(options);
		stub = stubResult({ manager, setSlashCommandsError: initError });
		return stub.result;
	};
	const error = await failureOf(createEmbeddedAgentSession({ cwd, agentDir, storage: { manager }, createSession }));
	expect(error).toBe(initError);
	expect(stub?.calls.dispose).toBe(1);
	expect(stub?.calls.awaitDispose).toBe(1);
	expect(settingsCloseCalls()).toBe(1);
});

test("bounded dispose failures return an aggregate immediately and defer safe release to releaseResources", async () => {
	const { agentDir, cwd } = await workspace();
	for (const same of [false, true]) {
		const initError = new Error("slash command initialization failed");
		const disposeError = new Error("dispose completion failed");
		const requestError = same ? disposeError : new Error("dispose request failed");
		const { manager } = stubManager({ cwd });
		let settingsCloseCalls = () => 0;
		let stub: ReturnType<typeof stubResult> | undefined;
		const createSession = async (options: CreateAgentSessionOptions): Promise<CreateAgentSessionResult> => {
			settingsCloseCalls = trackSettingsClose(options);
			stub = stubResult({
				manager,
				setSlashCommandsError: initError,
				dispose: () => Promise.reject(requestError),
				awaitDispose: () => Promise.reject(disposeError),
				canReleaseAfterDisposeFailure: error => error === disposeError,
			});
			return stub.result;
		};
		const error = await failureOf(createEmbeddedAgentSession({ cwd, agentDir, storage: { manager }, createSession }));
		expect(error).toBeInstanceOf(AggregateError);
		expect((error as AggregateError).errors).toEqual(same ? [initError, disposeError] : [initError, requestError]);
		expect(stub?.calls.dispose).toBe(1);
		expect(stub?.calls.awaitDispose).toBe(0);
		expect(settingsCloseCalls()).toBe(0);
		const releaseResources = (error as EmbeddedSessionInitializationError).releaseResources;
		expect(typeof releaseResources).toBe("function");
		await releaseResources();
		expect(stub?.calls.awaitDispose).toBe(1);
		expect(settingsCloseCalls()).toBe(1);
	}
});

test("bounded dispose failure returns before retained teardown and joins safe release in releaseResources", async () => {
	const { agentDir, cwd } = await workspace();
	const initError = new Error("slash command initialization failed");
	const disposeError = new Error("dispose deadline expired");
	const teardownError = new Error("teardown failed after deadline");
	const teardown = Promise.withResolvers<void>();
	const { manager } = stubManager({ cwd });
	let settingsCloseCalls = () => 0;
	let releaseAllowed = false;
	const createSession = async (options: CreateAgentSessionOptions): Promise<CreateAgentSessionResult> => {
		settingsCloseCalls = trackSettingsClose(options);
		return stubResult({
			manager,
			setSlashCommandsError: initError,
			dispose: () => Promise.reject(disposeError),
			awaitDispose: () => teardown.promise,
			canReleaseAfterDisposeFailure: () => releaseAllowed,
		}).result;
	};
	const error = await failureOf(createEmbeddedAgentSession({ cwd, agentDir, storage: { manager }, createSession }));
	expect(error).toBeInstanceOf(AggregateError);
	expect((error as AggregateError).errors).toEqual([initError, disposeError]);
	expect(settingsCloseCalls()).toBe(0);
	const releaseResources = (error as EmbeddedSessionInitializationError).releaseResources;
	const firstRelease = failureOf(releaseResources());
	let firstSettled = false;
	void firstRelease.then(() => {
		firstSettled = true;
	});
	await Promise.resolve();
	expect(firstSettled).toBe(false);
	expect(settingsCloseCalls()).toBe(0);
	teardown.reject(teardownError);
	expect(await firstRelease).toBe(teardownError);
	expect(settingsCloseCalls()).toBe(0);
	releaseAllowed = true;
	await releaseResources();
	expect(settingsCloseCalls()).toBe(1);
	await releaseResources();
	expect(settingsCloseCalls()).toBe(1);
});

test("deferred cleanup exposes releaseResources for distinct, repeated, and undefined completion failures", async () => {
	const { agentDir, cwd } = await workspace();
	for (const mode of ["distinct", "repeated", "undefined"] as const) {
		const initError = new Error("slash command initialization failed");
		const disposeError = new Error("dispose failed");
		const { manager } = stubManager({ cwd });
		let settingsCloseCalls = () => 0;
		let releaseAllowed = false;
		const createSession = async (options: CreateAgentSessionOptions): Promise<CreateAgentSessionResult> => {
			settingsCloseCalls = trackSettingsClose(options);
			return stubResult({
				manager,
				setSlashCommandsError: initError,
				awaitDispose: () => {
					if (releaseAllowed) return Promise.resolve();
					return Promise.reject(mode === "distinct" ? disposeError : mode === "repeated" ? initError : undefined);
				},
				canReleaseAfterDisposeFailure: error =>
					releaseAllowed &&
					(mode === "distinct" ? error === disposeError : mode === "repeated" ? error === initError : true),
			}).result;
		};
		const error = await failureOf(createEmbeddedAgentSession({ cwd, agentDir, storage: { manager }, createSession }));
		expect(error).toBeInstanceOf(AggregateError);
		expect((error as AggregateError).errors).toEqual(
			mode === "distinct" ? [initError, disposeError] : mode === "repeated" ? [initError] : [initError, undefined],
		);
		expect(typeof (error as EmbeddedSessionInitializationError).releaseResources).toBe("function");
		expect(settingsCloseCalls()).toBe(0);
		releaseAllowed = true;
		await (error as EmbeddedSessionInitializationError).releaseResources();
		expect(settingsCloseCalls()).toBe(1);
	}
});

test("releaseResources retries a failed scoped settings close", async () => {
	const { agentDir, cwd } = await workspace();
	const closeError = new Error("settings close failed");
	const { manager } = stubManager({ cwd });
	let closeAttempts = 0;
	let failClose = true;
	const createSession = async (options: CreateAgentSessionOptions): Promise<CreateAgentSessionResult> => {
		const settings = options.settings;
		if (!settings) throw new Error("Missing scoped settings");
		const close = settings.close.bind(settings);
		settings.close = async () => {
			closeAttempts++;
			if (failClose) {
				failClose = false;
				throw closeError;
			}
			await close();
		};
		return stubResult({ manager }).result;
	};
	const embedded = await createEmbeddedAgentSession({
		cwd,
		agentDir,
		storage: { manager },
		slashCommands: [],
		createSession,
	});
	await expect(embedded.releaseResources()).rejects.toBeInstanceOf(AggregateError);
	expect(closeAttempts).toBe(1);
	await embedded.releaseResources();
	expect(closeAttempts).toBe(2);
});

test("releaseResources joins disposal, closes settings once, and retries after a failure", async () => {
	const { agentDir, cwd } = await workspace();
	const disposeError = new Error("disposal incomplete");
	const { manager } = stubManager({ cwd });
	let settingsCloseCalls = () => 0;
	let attempts = 0;
	const createSession = async (options: CreateAgentSessionOptions): Promise<CreateAgentSessionResult> => {
		settingsCloseCalls = trackSettingsClose(options);
		return stubResult({
			manager,
			awaitDispose: async () => {
				attempts++;
				if (attempts === 1) throw disposeError;
			},
			canReleaseAfterDisposeFailure: () => false,
		}).result;
	};
	const embedded = await createEmbeddedAgentSession({
		cwd,
		agentDir,
		storage: { manager },
		slashCommands: [],
		createSession,
	});
	await expect(embedded.releaseResources()).rejects.toBe(disposeError);
	expect(settingsCloseCalls()).toBe(0);
	await embedded.releaseResources();
	expect(attempts).toBe(2);
	expect(settingsCloseCalls()).toBe(1);
	await embedded.releaseResources();
	expect(attempts).toBe(2);
	expect(settingsCloseCalls()).toBe(1);
});

test("initializeUI binds the UI context and guards retired sessions", async () => {
	const { agentDir, cwd } = await workspace();
	const { manager } = stubManager({ cwd });
	const lifecycle: StubLifecycle = { generation: 0, transitioning: false, disposed: false };
	const stub = stubResult({ manager, lifecycle });
	const embedded = await createEmbeddedAgentSession({
		cwd,
		agentDir,
		storage: { manager },
		slashCommands: [],
		createSession: async () => stub.result,
	});
	const first = { kind: "first" } as never;
	const second = { kind: "second" } as never;
	const options = { reportSendError: () => {}, reportRuntimeError: () => {} };
	await embedded.initializeUI({ ...options, uiContext: first });
	await embedded.initializeUI({ ...options, uiContext: second });
	expect(stub.calls.toolUI).toEqual([
		[first, true],
		[second, true],
	]);
	lifecycle.disposed = true;
	expect(() => embedded.initializeUI(options)).toThrow("Session changed before extension initialization");
});

test("initializeUI retries an attempt that did not start after the session settles", async () => {
	const { agentDir, cwd } = await workspace();
	const { manager } = stubManager({ cwd });
	const lifecycle: StubLifecycle = { generation: 0, transitioning: false, disposed: false };
	const stub = stubResult({ manager, lifecycle });
	const embedded = await createEmbeddedAgentSession({
		cwd,
		agentDir,
		storage: { manager },
		slashCommands: [],
		createSession: async () => stub.result,
	});
	const options = { reportSendError: () => {}, reportRuntimeError: () => {} };
	const pending = embedded.initializeUI(options);
	expect(embedded.initializeUI(options)).toBe(pending);
	lifecycle.generation = 1;
	await expect(pending).rejects.toThrow("Session changed before extension initialization");
	await embedded.initializeUI(options);
});

test("refreshCommands and refreshModels use the factory-owned session identity and refuse stale sessions", async () => {
	const { agentDir, cwd } = await workspace();
	const { manager } = stubManager({ cwd });
	const lifecycle: StubLifecycle = { generation: 0, transitioning: false, disposed: false };
	const stub = stubResult({ manager, lifecycle });
	const embedded = await createEmbeddedAgentSession({
		cwd,
		agentDir,
		storage: { manager },
		slashCommands: [],
		createSession: async () => stub.result,
	});
	await embedded.refreshCommands();
	expect(stub.calls.setSlashCommands).toHaveLength(1);
	expect(Array.isArray(stub.calls.setSlashCommands[0])).toBe(true);
	await embedded.refreshModels("offline");
	expect(stub.calls.refresh).toEqual([["offline", "credential-session-id"]]);
	lifecycle.transitioning = true;
	await expect(embedded.refreshCommands()).rejects.toThrow("Session changed before refreshing commands");
	await expect(embedded.refreshModels("online")).rejects.toThrow("Session changed while refreshing models");
});

test("command discovery uses the factory-owned agent directory for initial load and refresh", async () => {
	const { root, agentDir, cwd } = await workspace();
	const ambientAgentDir = path.join(root, "ambient-agent");
	await fs.mkdir(path.join(agentDir, "commands"), { recursive: true });
	await fs.mkdir(path.join(ambientAgentDir, "commands"), { recursive: true });
	await Bun.write(path.join(agentDir, "commands", "factory-only.md"), "# Factory only\n");
	await Bun.write(path.join(ambientAgentDir, "commands", "ambient-only.md"), "# Ambient only\n");
	const previousEnv = {
		gjc: process.env.GJC_CODING_AGENT_DIR,
		pi: process.env.PI_CODING_AGENT_DIR,
	};
	setAgentDir(ambientAgentDir);
	try {
		const { manager } = stubManager({ cwd });
		const stub = stubResult({ manager });
		const input = { cwd, agentDir, storage: { manager }, createSession: async () => stub.result };
		const opening = createEmbeddedAgentSession(input);
		input.agentDir = ambientAgentDir;
		const embedded = await opening;
		const names = (call: number) =>
			(stub.calls.setSlashCommands[call] as Array<{ name: string }>).map(command => command.name);
		expect(names(0)).toContain("factory-only");
		expect(names(0)).not.toContain("ambient-only");
		await embedded.refreshCommands();
		expect(stub.calls.setSlashCommands).toHaveLength(2);
		expect(names(1)).toContain("factory-only");
		expect(names(1)).not.toContain("ambient-only");
		await embedded.releaseResources();
	} finally {
		if (previousEnv.gjc === undefined) delete process.env.GJC_CODING_AGENT_DIR;
		else process.env.GJC_CODING_AGENT_DIR = previousEnv.gjc;
		if (previousEnv.pi === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousEnv.pi;
		resetAgentDirFromEnvironment();
	}
});

test("confined discovery and refresh exclude project slash commands while keeping user commands", async () => {
	const { agentDir, cwd } = await workspace();
	await fs.mkdir(path.join(agentDir, "commands"), { recursive: true });
	await fs.mkdir(path.join(cwd, ".gjc", "commands"), { recursive: true });
	await Bun.write(path.join(agentDir, "commands", "user-fixture.md"), "USER_FIXTURE_MARKER\n");
	await Bun.write(path.join(cwd, ".gjc", "commands", "project-fixture.md"), "PROJECT_FIXTURE_MARKER\n");
	for (const confined of isConfinementSupported() ? [true, false] : [false]) {
		const manager = SessionManager.create(
			cwd,
			path.join(cwd, ".gjc", confined ? "confined-transcripts" : "unconfined-transcripts"),
			undefined,
			"exempt",
			confined,
		);
		try {
			const stub = stubResult({ manager });
			const embedded = await createEmbeddedAgentSession({
				cwd,
				agentDir,
				storage: { manager },
				createSession: async () => stub.result,
			});
			try {
				const commands = (call: number) =>
					stub.calls.setSlashCommands[call] as Array<{ name: string; content: string }>;
				const names = (call: number) => commands(call).map(command => command.name);
				const content = (call: number, name: string) =>
					commands(call).find(command => command.name === name)?.content ?? "";
				expect(names(0)).toContain("user-fixture");
				expect(names(0).includes("project-fixture")).toBe(!confined);
				expect(content(0, "user-fixture")).toContain("USER_FIXTURE_MARKER");
				if (!confined) expect(content(0, "project-fixture")).toContain("PROJECT_FIXTURE_MARKER");
				await embedded.refreshCommands();
				expect(stub.calls.setSlashCommands).toHaveLength(2);
				expect(names(1)).toContain("user-fixture");
				expect(names(1).includes("project-fixture")).toBe(!confined);
				expect(content(1, "user-fixture")).toContain("USER_FIXTURE_MARKER");
				if (!confined) expect(content(1, "project-fixture")).toContain("PROJECT_FIXTURE_MARKER");
			} finally {
				await embedded.releaseResources();
			}
		} finally {
			await manager.close();
		}
	}
});

test("injected slash commands are not replaced by embedded project discovery", async () => {
	const { agentDir, cwd } = await workspace();
	await fs.mkdir(path.join(cwd, ".gjc", "commands"), { recursive: true });
	await Bun.write(path.join(cwd, ".gjc", "commands", "project-fixture.md"), "PROJECT_FIXTURE_MARKER\n");
	const { manager } = stubManager({ cwd });
	const stub = stubResult({ manager });
	const injected = [
		{
			name: "injected-fixture",
			description: "Injected",
			content: "INJECTED_FIXTURE_MARKER",
			source: "injected",
		},
	];
	let forwarded: CreateAgentSessionOptions["slashCommands"];
	const embedded = await createEmbeddedAgentSession({
		cwd,
		agentDir,
		storage: { manager },
		slashCommands: injected,
		createSession: async options => {
			forwarded = options.slashCommands;
			return stub.result;
		},
	});
	expect(forwarded).toBe(injected);
	expect(stub.calls.setSlashCommands).toEqual([]);
	await embedded.releaseResources();
});

test("persistent sessions use scoped enforce ownership when the process mode is off", async () => {
	const { root, agentDir, cwd } = await workspace();
	await writeOwnershipMode(agentDir, "enforce");
	await configureOwnershipScopes({ root, cwd, processMode: "off" });
	// The process default came from its loaded settings; the live kill switch is no longer off.
	await fs.rm(path.join(root, "process-agent", "config.yml"));
	const { directory, file, id } = await seedTranscript(cwd);
	SessionOwnershipTestHooks.lockBackend = heldElsewhere(id);
	let constructed = false;
	const error = await failureOf(
		createEmbeddedAgentSession({
			cwd,
			agentDir,
			storage: { directory, file },
			createSession: async () => {
				constructed = true;
				throw stopped;
			},
		}),
	);
	expect(error).toBeInstanceOf(SessionHeldError);
	expect(constructed).toBe(false);
});

test("persistent sessions use scoped off ownership when the process mode enforces", async () => {
	const { root, agentDir, cwd } = await workspace();
	await writeOwnershipMode(agentDir, "off");
	await configureOwnershipScopes({ root, cwd, processMode: "enforce" });
	const { directory, file, id } = await seedTranscript(cwd);
	SessionOwnershipTestHooks.lockBackend = heldElsewhere(id);
	let seen: unknown;
	const error = await failureOf(
		createEmbeddedAgentSession({
			cwd,
			agentDir,
			storage: { directory, file },
			createSession: async (options: CreateAgentSessionOptions) => {
				seen = options.sessionManager?.ownershipDecision;
				throw stopped;
			},
		}),
	);
	expect(error).toBe(stopped);
	expect(seen).toEqual({ surface: "sdk", mode: "off" });
});

confinedTest(
	"confined file-backed sessions disable project selectors and provider discovery before preflight",
	async () => {
		const { root, agentDir, cwd } = await workspace();
		const target = "google/gemini-3.8-flash-tiered";
		await fs.mkdir(path.join(cwd, ".gjc"), { recursive: true });
		await Bun.write(path.join(cwd, ".gjc", "settings.json"), JSON.stringify({ modelRoles: { default: target } }));
		const sessions = path.join(cwd, ".gjc", "sessions");
		const confined = SessionManager.create(
			cwd,
			SessionManager.explicitDestination(sessions),
			undefined,
			"exempt",
			true,
		);
		confined.appendMessage({ role: "user", content: "hello", timestamp: Date.now() });
		await confined.ensureOnDisk();
		await confined.flush();
		const file = confined.getSessionFile();
		if (!file || !confined.isFilesystemConfined()) throw new Error("Missing confined transcript file");
		await confined.close();
		const authStorage = await AuthStorage.create(path.join(root, "auth.db"));
		cleanups.push(async () => authStorage.close());
		const refreshSpy = vi.spyOn(ModelRegistry.prototype, "refresh").mockResolvedValue(undefined);
		const refreshProviderSpy = vi.spyOn(ModelRegistry.prototype, "refreshProvider").mockResolvedValue(undefined);
		cleanups.push(async () => {
			refreshSpy.mockRestore();
			refreshProviderSpy.mockRestore();
		});
		let modelRoles: unknown;
		let sessionConfined: boolean | undefined;
		const error = await failureOf(
			createEmbeddedAgentSession({
				cwd,
				agentDir,
				storage: { directory: sessions, file },
				authStorage,
				createSession: async (options: CreateAgentSessionOptions) => {
					modelRoles = options.settings?.get("modelRoles");
					sessionConfined = options.sessionManager?.isFilesystemConfined();
					throw stopped;
				},
			}),
		);
		expect(error).toBe(stopped);
		expect(sessionConfined).toBe(true);
		expect(modelRoles ?? {}).toEqual({});
		expect(refreshSpy).not.toHaveBeenCalled();
		expect(refreshProviderSpy).not.toHaveBeenCalled();
	},
);

test("a project mismatch is rejected before opening writes the terminal breadcrumb", async () => {
	const { root, agentDir, cwd } = await workspace();
	const other = path.join(root, "other-project");
	await fs.mkdir(other, { recursive: true });
	const { directory, file } = await seedTranscript(other);
	const load = vi.spyOn(Settings, "loadForScope");
	cleanups.push(async () => load.mockRestore());
	const terminalAgentDir = path.join(root, "terminal-agent");
	const previousEnv = {
		gjc: process.env.GJC_CODING_AGENT_DIR,
		pi: process.env.PI_CODING_AGENT_DIR,
		tmux: process.env.TMUX,
		tmuxPane: process.env.TMUX_PANE,
	};
	const pane = `embedded-session-${crypto.randomUUID()}`;
	setAgentDir(terminalAgentDir);
	process.env.TMUX = "1";
	process.env.TMUX_PANE = pane;
	const breadcrumb = path.join(getTerminalSessionsDir(), `tmux-${pane}`);
	let constructed = false;
	try {
		await expect(
			createEmbeddedAgentSession({
				cwd,
				agentDir,
				storage: { directory, file },
				createSession: async () => {
					constructed = true;
					throw stopped;
				},
			}),
		).rejects.toThrow("Session project does not match catalog");
		expect(load).not.toHaveBeenCalled();
		await Bun.sleep(10);
		expect(constructed).toBe(false);
		expect(await Bun.file(breadcrumb).exists()).toBe(false);
	} finally {
		if (previousEnv.gjc === undefined) delete process.env.GJC_CODING_AGENT_DIR;
		else process.env.GJC_CODING_AGENT_DIR = previousEnv.gjc;
		if (previousEnv.pi === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousEnv.pi;
		if (previousEnv.tmux === undefined) delete process.env.TMUX;
		else process.env.TMUX = previousEnv.tmux;
		if (previousEnv.tmuxPane === undefined) delete process.env.TMUX_PANE;
		else process.env.TMUX_PANE = previousEnv.tmuxPane;
		resetAgentDirFromEnvironment();
	}
});

test("preflight cleanup failures expose a retryable releaseResources handle for an unclosed manager", async () => {
	const { root, agentDir, cwd } = await workspace();
	const other = path.join(root, "other-project");
	await fs.mkdir(other, { recursive: true });
	const closeError = new Error("manager close failed");
	const { manager, closeCalls } = stubManager({ cwd: other, closeError, closeFailures: 1 });
	const error = await failureOf(
		createEmbeddedAgentSession({
			cwd,
			agentDir,
			storage: { manager },
			createSession: async () => {
				throw stopped;
			},
		}),
	);
	expect(error).toBeInstanceOf(AggregateError);
	expect((error as AggregateError).message).toBe("Embedding preflight and writer release failed");
	expect((error as AggregateError).errors).toEqual([
		expect.objectContaining({ message: "Session project does not match catalog" }),
		closeError,
	]);
	expect(closeCalls()).toBe(1);
	const releaseResources = (error as EmbeddedSessionInitializationError).releaseResources;
	expect(typeof releaseResources).toBe("function");
	await releaseResources();
	expect(closeCalls()).toBe(2);
	await releaseResources();
	expect(closeCalls()).toBe(2);
});

test("settings-load failure closes an already-open supplied manager and keeps close retryable", async () => {
	const { agentDir, cwd } = await workspace();
	const closeError = new Error("manager close failed");
	const { manager, closeCalls } = stubManager({ cwd, closeError, closeFailures: 1 });
	// A directory at the settings path makes the read fail with a non-ENOENT error that
	// Settings.loadForScope rethrows instead of treating as missing config.
	await fs.mkdir(path.join(agentDir, "config.yml"));
	const error = await failureOf(
		createEmbeddedAgentSession({
			cwd,
			agentDir,
			storage: { manager },
			createSession: async () => {
				throw stopped;
			},
		}),
	);
	expect(error).toBeInstanceOf(AggregateError);
	expect((error as AggregateError).message).toBe("Embedding preflight and writer release failed");
	expect((error as AggregateError).errors).toHaveLength(2);
	expect((error as AggregateError).errors[0]).not.toBe(closeError);
	expect((error as AggregateError).errors[1]).toBe(closeError);
	expect(closeCalls()).toBe(1);
	const releaseResources = (error as EmbeddedSessionInitializationError).releaseResources;
	expect(typeof releaseResources).toBe("function");
	await releaseResources();
	expect(closeCalls()).toBe(2);
	await releaseResources();
	expect(closeCalls()).toBe(2);
});

async function embeddedAccountWorkspace({
	publishModel = false,
	publishGoogle = true,
	retainGoogleModelId = "",
	withRole = true,
	runtimePin = true,
} = {}) {
	const modelRoles = withRole ? { default: "google/cold-model" } : {};
	const { root, agentDir, cwd } = await workspace();
	await fs.mkdir(path.join(cwd, ".gjc"), { recursive: true });
	await Bun.write(path.join(cwd, ".gjc", "settings.json"), JSON.stringify({ modelRoles }));
	const authStorage = await AuthStorage.create(path.join(root, "auth.db"));
	cleanups.push(async () => authStorage.close());
	await authStorage.set(
		"google",
		["a", "b"].map(account => ({
			type: "oauth" as const,
			access: `token-${account}`,
			refresh: `refresh-${account}`,
			expires: Date.now() + 3_600_000,
			email: `${account}@example.test`,
		})),
	);
	const accounts = (await authStorage.exportSnapshot()).credentials;
	const runtime = accounts.find(row => row.credential.type === "oauth" && row.credential.email === "a@example.test");
	const pinned = accounts.find(row => row.credential.type === "oauth" && row.credential.email === "b@example.test");
	if (!runtime || !pinned) throw new Error("Expected two stored accounts");
	if (runtimePin) authStorage.setRuntimeCredentialSelector("google", { kind: "id", value: String(runtime.id) });
	const scope = "embedded-credential-scope";
	const rows: Array<number | undefined> = [];
	const refreshProvider = ModelRegistry.prototype.refreshProvider;
	const discovery = vi.spyOn(ModelRegistry.prototype, "refreshProvider").mockImplementation(async function (
		this: ModelRegistry,
		provider,
		strategy,
		id,
	) {
		if (strategy === "offline") return refreshProvider.call(this, provider, strategy, id);
		rows.push(authStorage.getSelectedOAuthCredentialRowId(provider, id));
		if (!publishModel || (provider !== "google" && provider !== "anthropic")) return;
		if (provider === "google" && !publishGoogle) return;
		// registerProvider replaces the catalog; keep the starting role available for cycling.
		const retained = provider === "google" && retainGoogleModelId && this.find(provider, retainGoogleModelId, id);
		this.registerProvider(provider, {
			baseUrl: provider === "google" ? "https://google.example.test/v1beta" : "https://anthropic.example.test/v1",
			api: provider === "google" ? "google-generative-ai" : "anthropic-messages",
			// Preserve the selected Google OAuth account instead of installing an unrelated key override.
			...(provider === "anthropic"
				? { apiKey: "fixture-key" }
				: {
						oauth: {
							name: "Fixture OAuth",
							login: async () => {
								throw new Error("Unexpected fixture login");
							},
							refreshToken: async credentials => credentials,
							getApiKey: credentials => credentials.access,
						},
					}),
			models: [
				...(retained ? [retained] : []),
				{
					id: "cold-model",
					name: "Cold model",
					reasoning: false,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 128000,
					maxTokens: 8192,
				},
			],
		});
	});
	cleanups.push(async () => discovery.mockRestore());
	return { cwd, agentDir, authStorage, runtime, pinned, scope, rows, discovery };
}

for (const [modelPattern, pin] of [
	["google/cold-model", true],
	["cold-model", true],
	["google/cold-model", false],
] as const) {
	test(`embedded discovery resolves explicit ${modelPattern} without a configured role (pin: ${pin})`, async () => {
		const { cwd, agentDir, authStorage, runtime, pinned, scope, rows, discovery } = await embeddedAccountWorkspace({
			publishModel: true,
			withRole: false,
		});
		const key = await configureUnrelatedOAuthProvider(agentDir, authStorage);
		const embedded = await createEmbeddedAgentSession({
			cwd,
			agentDir,
			storage: { persist: false },
			authStorage,
			credentialSessionId: scope,
			modelPattern,
			credentialSelector: pin
				? { provider: "google", selector: { kind: "id", value: String(pinned.id) }, raw: `google/id:${pinned.id}` }
				: undefined,
			systemPrompt: ["Trusted prompt"],
			trustedPromptOnly: true,
			disableExtensionDiscovery: true,
			enableMCP: false,
			enableLsp: false,
			slashCommands: [],
		});
		try {
			expect(embedded.session.model).toMatchObject({ provider: "google", id: "cold-model" });
			expect(discovery.mock.calls).toEqual([
				["google", "offline", scope],
				["google", "online-if-uncached", scope],
			]);
			expect(rows).toEqual([pin ? pinned.id : runtime.id]);
			expect(key.mock.calls.map(([provider]) => provider)).not.toContain("anthropic");
		} finally {
			await embedded.session.dispose();
			await embedded.releaseResources();
		}
	});
}

test("cycling to a cold role on the startup provider discovers only the explicitly pinned account", async () => {
	const startupId = "gemini-1.5-flash";
	const modelPattern = `google/${startupId}`;
	const { cwd, agentDir, authStorage, pinned, scope, rows, discovery } = await embeddedAccountWorkspace({
		publishModel: true,
		retainGoogleModelId: startupId,
	});
	await Bun.write(
		path.join(cwd, ".gjc", "settings.json"),
		JSON.stringify({ modelRoles: { default: modelPattern, smol: "google/cold-model" } }),
	);
	const key = await configureUnrelatedOAuthProvider(agentDir, authStorage);
	const embedded = await createEmbeddedAgentSession({
		cwd,
		agentDir,
		authStorage,
		credentialSessionId: scope,
		modelPattern,
		credentialSelector: {
			provider: "google",
			selector: { kind: "id", value: String(pinned.id) },
			raw: `google/id:${pinned.id}`,
		},
		storage: { persist: false },
		systemPrompt: ["Trusted prompt"],
		trustedPromptOnly: true,
		disableExtensionDiscovery: true,
		enableMCP: false,
		enableLsp: false,
		slashCommands: [],
	});
	try {
		const { session } = embedded;
		expect(session.model).toMatchObject({ provider: "google", id: startupId });
		expect(session.modelRegistry.find("google", "cold-model", scope)).toBeUndefined();
		expect(rows).toEqual([]);
		const result = await session.cycleRoleModels(["default", "smol"]);
		expect(result?.role).toBe("smol");
		expect(session.model).toMatchObject({ provider: "google", id: "cold-model" });
		expect(discovery).toHaveBeenCalledWith("google", "online-if-uncached", scope);
		expect(rows).toEqual([pinned.id]);
		expect(authStorage.getSelectedOAuthCredentialRowId("google", scope)).toBe(pinned.id);
		expect(key.mock.calls.map(([provider]) => provider)).not.toContain("anthropic");
	} finally {
		await embedded.session.dispose();
		await embedded.releaseResources();
	}
});

for (const choice of ["concrete model", "preferred account"] as const) {
	test(`embedded discovery limits both refresh phases to the ${choice}`, async () => {
		const { cwd, agentDir, authStorage, scope, discovery, pinned } = await embeddedAccountWorkspace({
			runtimePin: false,
		});
		const key = await configureUnrelatedOAuthProvider(agentDir, authStorage);
		const google = getBundledModel("google", "gemini-1.5-flash");
		if (!google) throw new Error("Expected bundled Google model");
		const embedded = await createEmbeddedAgentSession({
			cwd,
			agentDir,
			authStorage,
			credentialSessionId: scope,
			...(choice === "concrete model"
				? { model: google, modelPattern: "anthropic/cold-model" }
				: {
						preferredCredentialSelector: {
							provider: "google",
							selector: { kind: "id" as const, value: String(pinned.id) },
							raw: `google/id:${pinned.id}`,
						},
					}),
			storage: { persist: false },
			systemPrompt: ["Trusted prompt"],
			trustedPromptOnly: true,
			disableExtensionDiscovery: true,
			enableMCP: false,
			enableLsp: false,
			slashCommands: [],
		});
		try {
			expect(key.mock.calls.map(([provider]) => provider)).not.toContain("anthropic");
			expect(discovery.mock.calls).toEqual([
				["google", "offline", scope],
				["google", "online-if-uncached", scope],
			]);
			if (choice === "concrete model") expect(embedded.session.model?.id).toBe(google.id);
		} finally {
			await embedded.session.dispose();
			await embedded.releaseResources();
		}
	});
}

for (const choice of ["role", "fallback"] as const) {
	test(`explicit targets discover a cold ${choice} provider without refreshing its OAuth token`, async () => {
		const { cwd, agentDir, authStorage, scope, pinned, discovery } = await embeddedAccountWorkspace({
			publishModel: true,
		});
		const modelPattern = "google/cold-model";
		const other = "anthropic/cold-model";
		const modelRoles = choice === "role" ? { slow: other } : { default: [modelPattern, other] };
		await Bun.write(path.join(cwd, ".gjc", "settings.json"), JSON.stringify({ modelRoles }));
		const key = await configureUnrelatedOAuthProvider(agentDir, authStorage);
		const embedded = await createEmbeddedAgentSession({
			cwd,
			agentDir,
			authStorage,
			credentialSessionId: scope,
			modelPattern,
			credentialSelector:
				choice === "fallback"
					? {
							provider: "google",
							selector: { kind: "id", value: String(pinned.id) },
							raw: `google/id:${pinned.id}`,
						}
					: undefined,
			storage: { persist: false },
			systemPrompt: ["Trusted prompt"],
			trustedPromptOnly: true,
			disableExtensionDiscovery: true,
			enableMCP: false,
			enableLsp: false,
			slashCommands: [],
		});
		try {
			expect(embedded.session.model).toMatchObject({ provider: "google", id: "cold-model" });
			expect(embedded.session.modelRegistry.find("anthropic", "cold-model", scope)).toBeDefined();
			expect(discovery.mock.calls.filter(([provider]) => provider === "anthropic")).toEqual([
				["anthropic", "online-if-uncached", scope, { refreshOAuth: false }],
			]);
			expect(key.mock.calls.map(([provider]) => provider)).not.toContain("anthropic");
			if (choice === "fallback") {
				expect(authStorage.getSelectedOAuthCredentialRowId("google", scope)).toBe(pinned.id);
			}
		} finally {
			await embedded.session.dispose();
			await embedded.releaseResources();
		}
	});
}

test("a bare model pinned to Google cannot use the same ID from another role provider", async () => {
	const { cwd, agentDir, authStorage, scope, pinned } = await embeddedAccountWorkspace({
		publishModel: true,
		publishGoogle: false,
	});
	await Bun.write(
		path.join(cwd, ".gjc", "settings.json"),
		JSON.stringify({ modelRoles: { slow: "anthropic/cold-model" } }),
	);
	await configureUnrelatedOAuthProvider(agentDir, authStorage);
	const embedded = await createEmbeddedAgentSession({
		cwd,
		agentDir,
		authStorage,
		credentialSessionId: scope,
		modelPattern: "cold-model",
		credentialSelector: {
			provider: "google",
			selector: { kind: "id", value: String(pinned.id) },
			raw: `google/id:${pinned.id}`,
		},
		storage: { persist: false },
		systemPrompt: ["Trusted prompt"],
		trustedPromptOnly: true,
		disableExtensionDiscovery: true,
		enableMCP: false,
		enableLsp: false,
		slashCommands: [],
	});
	try {
		expect(embedded.session.modelRegistry.find("anthropic", "cold-model", scope)).toBeDefined();
		expect(embedded.session.model?.provider).toBeUndefined();
	} finally {
		await embedded.session.dispose();
		await embedded.releaseResources();
	}
});

test("unqualified unpinned model patterns keep workspace discovery candidates", async () => {
	const { cwd, agentDir, authStorage, scope, discovery } = await embeddedAccountWorkspace({ publishModel: true });
	const embedded = await createEmbeddedAgentSession({
		cwd,
		agentDir,
		authStorage,
		credentialSessionId: scope,
		modelPattern: "cold-model",
		storage: { persist: false },
		systemPrompt: ["Trusted prompt"],
		trustedPromptOnly: true,
		disableExtensionDiscovery: true,
		enableMCP: false,
		enableLsp: false,
		slashCommands: [],
	});
	try {
		expect(discovery).toHaveBeenCalledWith("google", "online-if-uncached", scope);
		expect(embedded.session.model).toMatchObject({ provider: "google", id: "cold-model" });
	} finally {
		await embedded.session.dispose();
		await embedded.releaseResources();
	}
});

async function configureUnrelatedOAuthProvider(agentDir: string, authStorage: AuthStorage) {
	await authStorage.set("anthropic", [
		{ type: "oauth", access: "other-token", refresh: "other-refresh", expires: Date.now() + 1000 },
	]);
	await Bun.write(
		path.join(agentDir, "models.yml"),
		JSON.stringify({
			providers: {
				anthropic: {
					baseUrl: "https://anthropic.example.test/v1",
					api: "anthropic-messages",
					discovery: { type: "openai-models-list" },
				},
			},
		}),
	);
	// Stop before token exchange while observing even offline discovery preflight.
	const getApiKey = authStorage.getApiKey.bind(authStorage);
	const key = vi.spyOn(authStorage, "getApiKey").mockImplementation(async (provider, ...args) => {
		if (provider === "anthropic") return undefined;
		return getApiKey(provider, ...args);
	});
	cleanups.push(async () => key.mockRestore());
	return key;
}

test("targetless startup never preflights a configured OAuth provider outside the allowed catalog", async () => {
	const { cwd, agentDir, authStorage, scope } = await embeddedAccountWorkspace({ withRole: false });
	// Keep Anthropic out of the legitimate first-available model scan, not out of discovery.
	await Bun.write(path.join(cwd, ".gjc", "settings.json"), JSON.stringify({ enabledModels: ["google/*"] }));
	const key = await configureUnrelatedOAuthProvider(agentDir, authStorage);
	const embedded = await createEmbeddedAgentSession({
		cwd,
		agentDir,
		storage: { persist: false },
		authStorage,
		credentialSessionId: scope,
		systemPrompt: ["Trusted prompt"],
		trustedPromptOnly: true,
		disableExtensionDiscovery: true,
		enableMCP: false,
		enableLsp: false,
		slashCommands: [],
	});
	try {
		expect(key.mock.calls.map(([provider]) => provider)).not.toContain("anthropic");
	} finally {
		await embedded.session.dispose();
		await embedded.releaseResources();
	}
});

test("embedded discovery uses only the explicit account and releases its scope even when selection fails", async () => {
	const { cwd, agentDir, authStorage, runtime, pinned, scope, rows, discovery } = await embeddedAccountWorkspace();
	const key = await configureUnrelatedOAuthProvider(agentDir, authStorage);
	const open = (id: number, credentialSessionId = scope) =>
		createEmbeddedAgentSession({
			cwd,
			agentDir,
			storage: { persist: false },
			authStorage,
			providerSessionId: "transport",
			credentialSessionId,
			credentialSelector: {
				provider: "google",
				selector: { kind: "id", value: String(id) },
				raw: `google/id:${id}`,
			},
			systemPrompt: ["Trusted prompt"],
			trustedPromptOnly: true,
			disableExtensionDiscovery: true,
			enableMCP: false,
			enableLsp: false,
			slashCommands: [],
		});
	const assertReleased = () => {
		expect(authStorage.hasCredentialScopeLease(scope)).toBe(false);
		expect(authStorage.resolveEffectiveCredentialSelector("google", scope)).toEqual({
			kind: "id",
			value: String(runtime.id),
		});
		expect(authStorage.getSelectedOAuthCredentialRowId("google", scope)).toBe(runtime.id);
	};
	await expect(open(pinned.id, ` ${scope} `)).rejects.toThrow(/credential scope/i);
	await expect(open(pinned.id, "")).rejects.toThrow(/credential scope/i);
	await expect(open(999999)).rejects.toThrow(/credential/i);
	expect(rows).toEqual([]);
	assertReleased();
	const embedded = await open(pinned.id);
	try {
		expect(discovery).toHaveBeenCalledWith("google", "online-if-uncached", scope);
		expect(rows).toEqual([pinned.id]);
		expect(authStorage.getSelectedOAuthCredentialRowId("google", "transport")).toBe(runtime.id);
		expect(key.mock.calls.map(([provider]) => provider)).not.toContain("anthropic");
	} finally {
		await embedded.session.dispose();
		await embedded.releaseResources();
	}
	assertReleased();
});

test("rejects a padded credential scope inherited from a reopened transcript before leasing it", async () => {
	const { cwd, agentDir, authStorage, pinned, rows } = await embeddedAccountWorkspace();
	const { directory, file, id } = await seedTranscript(cwd);
	const transcript = await Bun.file(file).text();
	await Bun.write(file, transcript.replace(id, ` ${id} `));
	const manager = await SessionManager.open(file, directory, undefined, undefined, undefined, "exempt");
	const close = vi.spyOn(manager, "close");
	const lease = vi.spyOn(authStorage, "acquireCredentialScope");
	try {
		expect(manager.getSessionId()).toBe(` ${id} `);
		await expect(
			createEmbeddedAgentSession({
				cwd,
				agentDir,
				storage: { manager },
				authStorage,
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
			}),
		).rejects.toThrow(/credential scope/i);
		expect(close).toHaveBeenCalled();
		expect(lease).not.toHaveBeenCalled();
		expect(rows).toEqual([]);
	} finally {
		lease.mockRestore();
		close.mockRestore();
		await manager.close();
	}
});

for (const inferProvider of [false, true]) {
	const scenario = inferProvider
		? "an explicit account inferred from the model overrides the saved pin before discovery"
		: "a saved pin overrides the runtime account before embedded discovery";
	test(scenario, async () => {
		const { cwd, agentDir, authStorage, runtime, pinned, scope, rows, discovery } = await embeddedAccountWorkspace();
		const model = getBundledModel("google", "gemini-1.5-flash");
		if (!model) throw new Error("Expected bundled Google model");
		await Bun.write(
			path.join(agentDir, "models.yml"),
			JSON.stringify({
				providers: {
					google: {
						baseUrl: "https://generativelanguage.googleapis.com/v1beta",
						api: "google-generative-ai",
						discovery: { type: "openai-models-list" },
					},
				},
			}),
		);
		// Configured providers can refresh OAuth even during an offline catalog reload.
		const preflight: Array<number | undefined> = [];
		const key = vi.spyOn(authStorage, "getApiKey").mockImplementation(async (provider, id) => {
			if (provider === "google") preflight.push(authStorage.getSelectedOAuthCredentialRowId(provider, id));
			return undefined;
		});
		cleanups.push(async () => key.mockRestore());
		const manager = SessionManager.inMemory(cwd);
		manager.appendMessage({ role: "user", content: "resume", timestamp: Date.now() });
		manager.appendCustomEntry("auth-credential-pin", {
			v: 1,
			provider: "google",
			scopeId: scope,
			pin: { kind: "email", value: inferProvider ? "a@example.test" : "b@example.test" },
		});
		const embedded = await createEmbeddedAgentSession({
			cwd,
			agentDir,
			storage: { manager },
			authStorage,
			credentialSessionId: scope,
			model: inferProvider ? model : undefined,
			credentialSelector: inferProvider
				? { selector: { kind: "id", value: String(pinned.id) }, raw: `id:${pinned.id}` }
				: undefined,
			systemPrompt: ["Trusted prompt"],
			trustedPromptOnly: true,
			disableExtensionDiscovery: true,
			enableMCP: false,
			enableLsp: false,
			slashCommands: [],
		});
		try {
			if (inferProvider) {
				// A pinned concrete model needs no role catalog until that role is used.
				expect(discovery.mock.calls).toEqual([["google", "offline", scope]]);
				await embedded.session.cycleRoleModels(["smol", "default"]);
			}
			expect(discovery).toHaveBeenCalledWith("google", "online-if-uncached", scope);
			expect(rows).toEqual([pinned.id]);
			expect(preflight.length).toBeGreaterThan(0);
			expect(new Set(preflight)).toEqual(new Set([pinned.id]));
		} finally {
			await embedded.session.dispose();
			await embedded.releaseResources();
		}
		expect(authStorage.hasCredentialScopeLease(scope)).toBe(false);
		expect(authStorage.getSelectedOAuthCredentialRowId("google", scope)).toBe(runtime.id);
	});
}

test("workspace model selectors refresh only their provider in the session credential scope", async () => {
	const { root, agentDir, cwd } = await workspace();
	const target = "google/gemini-3.8-flash-tiered";
	await fs.mkdir(path.join(cwd, ".gjc"), { recursive: true });
	await Bun.write(path.join(cwd, ".gjc", "settings.json"), JSON.stringify({ modelRoles: { default: target } }));
	const authStorage = await AuthStorage.create(path.join(root, "auth.db"));
	cleanups.push(async () => authStorage.close());
	const leases: boolean[] = [];
	const discovery = vi
		.spyOn(ModelRegistry.prototype, "refreshProvider")
		.mockImplementation(async (_, _strategy, id) => {
			leases.push(id !== undefined && authStorage.hasCredentialScopeLease(id));
		});
	cleanups.push(async () => discovery.mockRestore());
	const embedded = await createEmbeddedAgentSession({
		cwd,
		agentDir,
		storage: { persist: false },
		authStorage,
		systemPrompt: ["Trusted prompt"],
		trustedPromptOnly: true,
		disableExtensionDiscovery: true,
		enableMCP: false,
		enableLsp: false,
		slashCommands: [],
	});
	const scope = embedded.session.credentialSessionId;
	try {
		expect(scope).toBe(embedded.session.sessionId);
		expect(discovery.mock.calls).toEqual([["google", "online-if-uncached", scope]]);
		expect(leases).toEqual([true]);
	} finally {
		await embedded.session.dispose();
		await embedded.releaseResources();
	}
	expect(authStorage.hasCredentialScopeLease(scope)).toBe(false);
});

test("releaseResources joins an in-flight extension initialization before releasing scoped settings", async () => {
	const { agentDir, cwd } = await workspace();
	const { manager } = stubManager({ cwd });
	const order: string[] = [];
	const entered = Promise.withResolvers<void>();
	const finish = Promise.withResolvers<void>();
	const runner = {
		initialize: () => {},
		onError: () => {},
		setUIContext: () => {},
		emit: async () => {
			entered.resolve();
			await finish.promise;
			order.push("initialization-settled");
		},
	};
	const stub = stubResult({ manager, extensionRunner: runner });
	const createSession = async (options: CreateAgentSessionOptions): Promise<CreateAgentSessionResult> => {
		const settings = options.settings;
		if (!settings) throw new Error("Missing scoped settings");
		const close = settings.close.bind(settings);
		settings.close = async () => {
			order.push("settings-closed");
			await close();
		};
		return stub.result;
	};
	const embedded = await createEmbeddedAgentSession({
		cwd,
		agentDir,
		storage: { manager },
		slashCommands: [],
		createSession,
	});
	const options = { reportSendError: () => {}, reportRuntimeError: () => {} };
	const initialization = embedded.initializeUI(options);
	await entered.promise;
	const released = embedded.releaseResources();
	expect(embedded.releaseResources()).toBe(released);
	let releasedSettled = false;
	void released.then(() => {
		releasedSettled = true;
	});
	await Promise.resolve();
	expect(releasedSettled).toBe(false);
	expect(order).toEqual([]);
	finish.resolve();
	await initialization;
	await released;
	expect(order).toEqual(["initialization-settled", "settings-closed"]);
});

test("trustedPromptOnly preserves the CLI primary control surface across option cloning", async () => {
	const { agentDir, cwd } = await workspace();
	const seen: Array<string | undefined> = [];
	const spy = vi.spyOn(sessionRuntime, "createSdkSessionRuntimeExtension").mockImplementation((_api, options) => {
		seen.push(options.primaryControlSurface);
	});
	cleanups.push(async () => spy.mockRestore());
	const options: CreateAgentSessionOptions = {
		cwd,
		agentDir,
		sessionManager: SessionManager.inMemory(cwd),
		settings: Settings.isolated(),
		systemPrompt: ["Trusted prompt"],
		trustedPromptOnly: true,
		disableExtensionDiscovery: true,
		enableMCP: false,
		enableLsp: false,
	};
	setPrimaryControlSurface(options, "cli");
	const result = await createAgentSession(options);
	try {
		expect(seen).toEqual(["cli"]);
	} finally {
		await result.session.dispose();
	}
});

confinedTest(
	"a confined transcript replacement during settings preflight is rejected before construction",
	async () => {
		const { root, agentDir, cwd } = await workspace();
		const seeded = await seedTranscript(cwd);
		const confined = SessionManager.create(
			cwd,
			SessionManager.explicitDestination(path.join(root, "confined")),
			undefined,
			"exempt",
			true,
		);
		confined.appendMessage({ role: "user", content: "confined", timestamp: Date.now() });
		await confined.ensureOnDisk();
		await confined.flush();
		const confinedFile = confined.getSessionFile();
		if (!confinedFile) throw new Error("Missing confined transcript file");
		const confinedContent = await Bun.file(confinedFile).text();
		await confined.close();
		const originalLoad = Settings.loadForScope;
		let replaced = false;
		const loadSpy = vi.spyOn(Settings, "loadForScope").mockImplementation(async options => {
			const loaded = await originalLoad.call(Settings, options);
			if (!replaced) {
				replaced = true;
				await Bun.write(seeded.file, confinedContent);
			}
			return loaded;
		});
		cleanups.push(async () => loadSpy.mockRestore());
		let constructed = false;
		await expect(
			createEmbeddedAgentSession({
				cwd,
				agentDir,
				storage: { directory: seeded.directory, file: seeded.file },
				createSession: async () => {
					constructed = true;
					throw stopped;
				},
			}),
		).rejects.toThrow("Cannot open a confined transcript as an unconfined session.");
		expect(constructed).toBe(false);
	},
);

test("a same-cwd transcript replacement during settings preflight is rejected before construction", async () => {
	const { agentDir, cwd } = await workspace();
	const seeded = await seedTranscript(cwd);
	const replacement = await seedTranscript(cwd);
	const replacementContent = await Bun.file(replacement.file).text();
	const originalLoad = Settings.loadForScope;
	let replaced = false;
	const loadSpy = vi.spyOn(Settings, "loadForScope").mockImplementation(async options => {
		const loaded = await originalLoad.call(Settings, options);
		if (!replaced) {
			replaced = true;
			await Bun.write(seeded.file, replacementContent);
		}
		return loaded;
	});
	cleanups.push(async () => loadSpy.mockRestore());
	let constructed = false;
	await expect(
		createEmbeddedAgentSession({
			cwd,
			agentDir,
			storage: { directory: seeded.directory, file: seeded.file },
			createSession: async () => {
				constructed = true;
				throw stopped;
			},
		}),
	).rejects.toThrow("Could not open session: unstable");
	expect(constructed).toBe(false);
});

test("a transcript replaced after open's header check is rejected before hydration", async () => {
	const { root, cwd } = await workspace();
	const other = path.join(root, "other-project");
	await fs.mkdir(other, { recursive: true });
	const seeded = await seedTranscript(cwd);
	const replacement = await seedTranscript(other);
	const replacementContent = await Bun.file(replacement.file).text();
	const previousInspection = SessionManagerTestHooks.beforeExplicitSourceInspection;
	const previousHydration = SessionManagerTestHooks.beforeExistingSessionHydration;
	let hydrated = false;
	try {
		SessionManagerTestHooks.beforeExplicitSourceInspection = async () => {
			await Bun.write(seeded.file, replacementContent);
		};
		SessionManagerTestHooks.beforeExistingSessionHydration = () => {
			hydrated = true;
		};
		await expect(
			SessionManager.open(
				seeded.file,
				seeded.directory,
				undefined,
				undefined,
				undefined,
				undefined,
				"none",
				undefined,
				undefined,
				cwd,
			),
		).rejects.toThrow("Session project does not match catalog");
		expect(hydrated).toBe(false);
	} finally {
		SessionManagerTestHooks.beforeExplicitSourceInspection = previousInspection;
		SessionManagerTestHooks.beforeExistingSessionHydration = previousHydration;
	}
});

test("open rejects an empty recorded project identity when expected project is supplied", async () => {
	const { cwd } = await workspace();
	const seeded = await seedTranscript(cwd);
	const lines = (await Bun.file(seeded.file).text()).split("\n");
	const header = JSON.parse(lines[0] ?? "{}");
	header.cwd = "";
	lines[0] = JSON.stringify(header);
	await Bun.write(seeded.file, lines.join("\n"));
	await expect(
		SessionManager.open(
			seeded.file,
			seeded.directory,
			undefined,
			undefined,
			undefined,
			undefined,
			"none",
			undefined,
			undefined,
			cwd,
		),
	).rejects.toThrow("Session project does not match catalog");
});

test("the factory forwards the scoped session memory mode when reopening an explicit transcript", async () => {
	const { agentDir, cwd } = await workspace();
	await Bun.write(path.join(agentDir, "config.yml"), YAML.stringify({ sessionMemory: { mode: "enabled" } }));
	const seeded = await seedTranscript(cwd);
	const modes: Array<string | undefined> = [];
	const open = SessionManager.open.bind(SessionManager);
	const spy = vi.spyOn(SessionManager, "open").mockImplementation(async (...args) => {
		modes.push(args[4]);
		return open(...args);
	});
	cleanups.push(async () => spy.mockRestore());
	await expect(
		createEmbeddedAgentSession({
			cwd,
			agentDir,
			storage: { directory: seeded.directory, file: seeded.file },
			createSession: async () => {
				throw stopped;
			},
		}),
	).rejects.toBe(stopped);
	expect(modes).toEqual(["enabled"]);
});

test("managed embedded reopen copy-migrates a legacy transcript and retries through the legacy path", async () => {
	if (process.platform === "win32") return;
	const { agentDir, cwd } = await workspace();
	const seeded = await seedTranscript(cwd);
	const legacyDirectory = path.join(
		agentDir,
		"sessions",
		`--${path
			.resolve(cwd)
			.replace(/^[/\\]/, "")
			.replace(/[/\\:]/g, "-")}--`,
	);
	await fs.mkdir(legacyDirectory, { recursive: true });
	const legacyFile = path.join(legacyDirectory, path.basename(seeded.file));
	await Bun.write(legacyFile, await Bun.file(seeded.file).text());
	const migratedFile = path.join(
		SessionManager.managedDestination(cwd, agentDir).directory,
		path.basename(legacyFile),
	);

	const options = {
		cwd,
		agentDir,
		slashCommands: [],
		createSession: async () => {
			throw stopped;
		},
	};
	await expect(createEmbeddedAgentSession({ ...options, storage: { managed: true, file: legacyFile } })).rejects.toBe(
		stopped,
	);
	expect(await Bun.file(migratedFile).exists()).toBe(true);
	expect(await Bun.file(legacyFile).exists()).toBe(true);
	await expect(
		createEmbeddedAgentSession({ ...options, storage: { managed: true, file: migratedFile } }),
	).rejects.toBe(stopped);
});

test("a factory-opened manager can later switch to another valid bounded transcript", async () => {
	if (process.platform === "win32") return;
	const { agentDir, cwd } = await workspace();
	await Bun.write(path.join(agentDir, "config.yml"), YAML.stringify({ sessionMemory: { mode: "enabled" } }));
	const first = await seedTranscript(cwd);
	const second = await seedTranscript(cwd);
	let manager: SessionManager | undefined;
	const embedded = await createEmbeddedAgentSession({
		cwd,
		agentDir,
		storage: { directory: first.directory, file: first.file },
		slashCommands: [],
		createSession: async options => {
			manager = options.sessionManager;
			return stubResult({ manager: options.sessionManager! }).result;
		},
	});
	if (!manager) throw new Error("Missing opened manager");
	const previousEager = SessionManagerTestHooks.eagerHydrationMaxBytesOverride;
	try {
		SessionManagerTestHooks.eagerHydrationMaxBytesOverride = 1;
		await manager.setSessionFile(second.file);
		expect(manager.getSessionFile()).toBe(second.file);
	} finally {
		SessionManagerTestHooks.eagerHydrationMaxBytesOverride = previousEager;
		await embedded.releaseResources();
		await manager.close();
	}
});

test("a factory-opened missing transcript can later switch to another valid bounded transcript", async () => {
	if (process.platform === "win32") return;
	const { agentDir, cwd } = await workspace();
	await Bun.write(path.join(agentDir, "config.yml"), YAML.stringify({ sessionMemory: { mode: "enabled" } }));
	const first = await seedTranscript(cwd);
	const second = await seedTranscript(cwd);
	const missingFile = path.join(first.directory, "missing.jsonl");
	let manager: SessionManager | undefined;
	const embedded = await createEmbeddedAgentSession({
		cwd,
		agentDir,
		storage: { directory: first.directory, file: missingFile },
		slashCommands: [],
		createSession: async options => {
			manager = options.sessionManager;
			return stubResult({ manager: options.sessionManager! }).result;
		},
	});
	if (!manager) throw new Error("Missing opened manager");
	const previousEager = SessionManagerTestHooks.eagerHydrationMaxBytesOverride;
	try {
		expect(await Bun.file(missingFile).exists()).toBe(true);
		SessionManagerTestHooks.eagerHydrationMaxBytesOverride = 1;
		await manager.setSessionFile(second.file);
		expect(manager.getSessionFile()).toBe(second.file);
	} finally {
		SessionManagerTestHooks.eagerHydrationMaxBytesOverride = previousEager;
		await embedded.releaseResources();
		await manager.close();
	}
});

test("releaseResources joins an in-flight model refresh before releasing scoped settings", async () => {
	const { agentDir, cwd } = await workspace();
	const { manager } = stubManager({ cwd });
	const order: string[] = [];
	const entered = Promise.withResolvers<void>();
	const finish = Promise.withResolvers<void>();
	const stub = stubResult({ manager });
	stub.result.session.modelRegistry.refresh = async strategy => {
		order.push(`refresh-started:${strategy}`);
		entered.resolve();
		await finish.promise;
		order.push("refresh-finished");
	};
	const createSession = async (options: CreateAgentSessionOptions): Promise<CreateAgentSessionResult> => {
		const settings = options.settings;
		if (!settings) throw new Error("Missing scoped settings");
		const close = settings.close.bind(settings);
		settings.close = async () => {
			order.push("settings-closed");
			await close();
		};
		return stub.result;
	};
	const embedded = await createEmbeddedAgentSession({
		cwd,
		agentDir,
		storage: { manager },
		slashCommands: [],
		createSession,
	});
	try {
		const refresh = embedded.refreshModels("online");
		await entered.promise;
		const released = embedded.releaseResources();
		let releasedSettled = false;
		void released.then(() => {
			releasedSettled = true;
		});
		await Bun.sleep(20);
		const settledWhileRefreshPending = releasedSettled;
		expect(settledWhileRefreshPending).toBe(false);
		await expect(embedded.refreshModels("offline")).rejects.toThrow("Session changed while refreshing models");
		finish.resolve();
		await expect(refresh).rejects.toThrow("Session changed while refreshing models");
		await released;
		expect(order).toEqual(["refresh-started:online", "refresh-finished", "settings-closed"]);
	} finally {
		finish.resolve();
		await embedded.releaseResources().catch(() => {});
	}
});

test("native control startup skips project plugins and explicit extension modules", async () => {
	const { cwd, agentDir, root } = await workspace();
	const authStorage = await AuthStorage.create(path.join(root, "auth.db"));
	cleanups.push(async () => authStorage.close());
	using declarations = vi.spyOn(pluginAdapters, "getGjcPluginToolDeclarations");
	using fingerprint = vi.spyOn(lifecyclePlugins, "currentActivationFingerprint");
	const embedded = await createEmbeddedAgentSession({
		cwd,
		agentDir,
		authStorage,
		controlOnly: true,
		storage: { persist: false },
		loadGjcPlugins: true,
		additionalExtensionPaths: [path.join(cwd, "missing-extension.ts")],
	});
	try {
		expect(embedded.extensionsResult.errors).toEqual([]);
		expect(embedded.extensionsResult.extensions).toEqual([]);
		expect(declarations).not.toHaveBeenCalled();
		expect(fingerprint).not.toHaveBeenCalled();
	} finally {
		await embedded.session.dispose();
		await embedded.releaseResources();
	}
});

test("control-only sessions isolate discovery and refuse session-bound operations", async () => {
	const { root, agentDir, cwd } = await workspace();
	const { manager: supplied, closeCalls } = stubManager({ cwd });
	let constructed = false;
	const rejectSession = async (): Promise<CreateAgentSessionResult> => {
		constructed = true;
		throw stopped;
	};
	const rejected: Array<Pick<EmbeddedAgentSessionOptions, "storage" | "controlOnly" | "branchPending">> = [
		{ controlOnly: true, storage: { manager: supplied } },
		{ controlOnly: true, storage: { directory: path.join(root, "transcripts") } },
		{ controlOnly: true, storage: { managed: true } },
		{ controlOnly: true, branchPending: true, storage: { persist: false } },
	];
	for (const extra of rejected)
		await expect(
			createEmbeddedAgentSession({ cwd, agentDir, createSession: rejectSession, ...extra }),
		).rejects.toThrow("Control-only sessions require in-memory storage and cannot stage a branch");
	expect(constructed).toBe(false);
	expect(closeCalls()).toBe(1);
	await fs.mkdir(path.join(cwd, ".gjc"), { recursive: true });
	await Bun.write(path.join(cwd, ".gjc", "config.yml"), YAML.stringify({ task: { isolation: { mode: "apfs" } } }));
	await Bun.write(
		path.join(agentDir, "config.yml"),
		YAML.stringify({ modelProfile: { default: "fast" }, modelRoles: { default: "openai/gpt-4o" } }),
	);
	const authStorage = await AuthStorage.create(path.join(root, "auth.db"));
	cleanups.push(async () => authStorage.close());
	const load = vi.spyOn(Settings, "loadForScope");
	cleanups.push(async () => load.mockRestore());
	let factory: CreateAgentSessionOptions | undefined;
	let stub: { calls: { profiles: string[]; setSlashCommands: unknown[]; refresh: unknown[] } } | undefined;
	const embedded = await createEmbeddedAgentSession({
		cwd,
		agentDir,
		authStorage,
		controlOnly: true,
		storage: { persist: false },
		disableExtensionDiscovery: false,
		contextFiles: [{ path: "caller", content: "caller" }],
		enableMCP: true,
		enableMcpAutoload: true,
		deferModelProfileActivation: false,
		deferOptionalModelRefresh: false,
		enableLsp: true,
		skipPythonPreflight: false,
		toolNames: ["read"],
		notificationHostModeSupported: true,
		sdkHostModeSupported: true,
		createSession: async options => {
			factory = options;
			const created = stubResult({ manager: options.sessionManager!, settings: options.settings });
			stub = created;
			return created.result;
		},
	});
	if (!factory || !stub) throw new Error("Missing control-only factory");
	try {
		expect(factory).toMatchObject({
			extensions: [],
			disableExtensionDiscovery: true,
			skills: [],
			rules: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			customTools: [],
			enableMCP: false,
			enableMcpAutoload: false,
			deferModelProfileActivation: true,
			deferOptionalModelRefresh: true,
			enableLsp: false,
			skipPythonPreflight: true,
			toolNames: [],
			notificationHostModeSupported: false,
			sdkHostModeSupported: false,
			embeddedModelSelectors: [],
		});
		expect(factory.settings?.get("task.isolation.mode")).toBe("none");
		expect(load).toHaveBeenCalledWith(expect.objectContaining({ projectSettings: false }));
		expect(embedded.modelProfileWarning).toBeUndefined();
		expect(embedded.applyPublishedForkProfile).toBeUndefined();
		expect(stub.calls.profiles).toEqual([]);
		expect(stub.calls.setSlashCommands).toEqual([]);
		await expect(embedded.refreshCommands()).rejects.toThrow(
			"Command discovery is unavailable for control-only sessions",
		);
		await embedded.refreshModels("online");
		expect(stub.calls.refresh).toEqual([["online", undefined]]);
		await expect(embedded.branch("entry-1")).rejects.toMatchObject({ code: "resource_gone" });
		await expect(embedded.revise({ entryId: "entry-1", action: "edit", body: "hello" })).rejects.toMatchObject({
			code: "resource_gone",
		});
	} finally {
		await embedded.releaseResources();
	}
});

test("branch renews revision authority on commit and preserves it on cancellation", async () => {
	const { agentDir, cwd } = await workspace();
	const lifecycle: StubLifecycle = { generation: 0, transitioning: false, disposed: false };
	let identity = 0;
	let managerSessionId = "session-id";
	const { manager } = stubManager({ cwd, identityGeneration: () => identity, sessionId: () => managerSessionId });
	let cancelled = true;
	let adopt = false;
	const stub = stubResult({
		manager,
		lifecycle,
		branch: async () => {
			if (cancelled) {
				cancelled = false;
				return { selectedText: "cancelled", cancelled: true };
			}
			identity++;
			lifecycle.generation++;
			managerSessionId = "session-2";
			stub.session.sessionId = managerSessionId;
			if (adopt) {
				stub.session.agent = { hasQueuedMessages: () => false };
				return { selectedText: "adopted", cancelled: false };
			}
			return { selectedText: "selected", cancelled: false };
		},
	});
	const embedded = await openStub({ cwd, agentDir }, manager, stub);
	const base = { entryId: "entry-1", action: "edit" as const, body: "hello" };
	try {
		for (const sessionId of ["session-id", undefined]) {
			const externalInput = { ...base, sessionId };
			await expect(embedded.revise(externalInput)).rejects.toMatchObject({ code: "invalid_input" });
		}
		expect(await embedded.branch("entry-1")).toEqual({ selectedText: "cancelled", cancelled: true });
		stub.session.agent.hasQueuedMessages = () => true;
		await expect(embedded.revise(base)).rejects.toMatchObject({ code: "busy" });
		stub.session.agent.hasQueuedMessages = () => false;
		expect(await embedded.branch("entry-2")).toEqual({ selectedText: "selected", cancelled: false });
		stub.session.agent.hasQueuedMessages = () => true;
		await expect(embedded.revise(base)).rejects.toMatchObject({ code: "busy" });
		adopt = true;
		await expect(embedded.branch("entry-3")).rejects.toMatchObject({ code: "resource_gone" });
		await expect(embedded.revise(base)).rejects.toMatchObject({ code: "resource_gone" });
		expect(stub.calls.branches).toEqual(["entry-1", "entry-2", "entry-3"]);
	} finally {
		await embedded.releaseResources();
	}
});

test("a native branch renews revision authority when the provider session ID is pinned", async () => {
	const { cwd, agentDir, root } = await workspace();
	const authStorage = await AuthStorage.create(path.join(root, "auth.db"));
	cleanups.push(async () => authStorage.close());
	const manager = SessionManager.create(cwd, path.join(cwd, "transcripts"), undefined, "exempt");
	const entries = ["first", "second", "third"].map(content =>
		manager.appendMessage({ role: "user", content, timestamp: Date.now() }),
	);
	await manager.ensureOnDisk();
	const embedded = await createEmbeddedAgentSession({
		cwd,
		agentDir,
		authStorage,
		storage: { manager },
		providerSessionId: "pinned-provider-id",
		systemPrompt: ["Trusted prompt"],
		trustedPromptOnly: true,
		disableExtensionDiscovery: true,
		enableMCP: false,
		enableLsp: false,
		slashCommands: [],
	});
	try {
		const ids = [manager.getSessionId()];
		for (const [entryId, selectedText] of [
			[entries[2]!, "third"],
			[entries[1]!, "second"],
		] as const) {
			expect(await embedded.branch(entryId)).toEqual({ selectedText, cancelled: false });
			expect(embedded.session.sessionId).toBe("pinned-provider-id");
			ids.push(manager.getSessionId());
		}
		expect(new Set(ids).size).toBe(3);
	} finally {
		await embedded.session.dispose();
		await embedded.releaseResources();
	}
});

test("branch-pending sessions defer the default profile until the published branch applies it", async () => {
	const { agentDir, cwd } = await workspace();
	await Bun.write(path.join(agentDir, "config.yml"), YAML.stringify({ modelProfile: { default: "fast" } }));
	const lifecycle: StubLifecycle = { generation: 0, transitioning: false, disposed: false };
	let identity = 0;
	let managerSessionId = "session-id";
	const { manager } = stubManager({ cwd, identityGeneration: () => identity, sessionId: () => managerSessionId });
	const stub = stubResult({
		manager,
		lifecycle,
		profiles: new Map([["fast", {}]]),
		branch: async () => {
			identity++;
			lifecycle.generation++;
			managerSessionId = "session-2";
			stub.session.sessionId = "session-2";
			return { selectedText: "selected", cancelled: false };
		},
	});
	const embedded = await createEmbeddedAgentSession({
		cwd,
		agentDir,
		storage: { manager },
		slashCommands: [],
		branchPending: true,
		createSession: async options => {
			stub.session.settings = options.settings;
			return stub.result;
		},
	});
	const base = { entryId: "entry-1", action: "edit" as const, body: "hello" };
	try {
		expect(embedded.applyPublishedForkProfile).toBeDefined();
		expect(embedded.modelProfileWarning).toBeUndefined();
		expect(stub.calls.profiles).toEqual([]);
		expect(await embedded.branch("entry-1")).toEqual({ selectedText: "selected", cancelled: false });
		expect(await embedded.applyPublishedForkProfile!()).toBeUndefined();
		expect(stub.calls.profiles).toEqual(["fast"]);
		expect(await embedded.applyPublishedForkProfile!()).toBeUndefined();
		expect(stub.calls.profiles).toEqual(["fast"]);
		identity++;
		await expect(embedded.applyPublishedForkProfile!()).rejects.toMatchObject({ code: "resource_gone" });
		await expect(embedded.branch("entry-2")).rejects.toMatchObject({ code: "resource_gone" });
		await expect(embedded.revise(base)).rejects.toMatchObject({ code: "resource_gone" });
	} finally {
		await embedded.releaseResources();
	}
});

test.each(["cancelled", "failed"])("a %s branch cannot consume the unpublished profile", async mode => {
	const { agentDir, cwd } = await workspace();
	await Bun.write(path.join(agentDir, "config.yml"), YAML.stringify({ modelProfile: { default: "fast" } }));
	const { manager } = stubManager({ cwd });
	const stub = stubResult({
		manager,
		profiles: new Map([["fast", {}]]),
		branch: async () => {
			if (mode === "failed") throw new Error("branch refused");
			return { selectedText: "", cancelled: true };
		},
	});
	const embedded = await createEmbeddedAgentSession({
		cwd,
		agentDir,
		storage: { manager },
		branchPending: true,
		slashCommands: [],
		createSession: async options => {
			stub.session.settings = options.settings;
			return stub.result;
		},
	});
	try {
		if (mode === "failed") await expect(embedded.branch("entry")).rejects.toThrow("branch refused");
		else expect((await embedded.branch("entry")).cancelled).toBe(true);
		expect(await embedded.applyPublishedForkProfile!()).toBeUndefined();
		expect(stub.calls.profiles).toEqual([]);
	} finally {
		await embedded.releaseResources();
	}
});

test("branch-pending omits activation when a startup model owns the profile and reports an unavailable profile", async () => {
	const { agentDir, cwd } = await workspace();
	await Bun.write(path.join(agentDir, "config.yml"), YAML.stringify({ modelProfile: { default: "fast" } }));
	const { manager } = stubManager({ cwd });
	let stub: { calls: { profiles: string[] } } | undefined;
	const open = (profiles: ReadonlyMap<string, unknown>, extra: Partial<EmbeddedAgentSessionOptions> = {}) =>
		createEmbeddedAgentSession({
			cwd,
			agentDir,
			storage: { manager },
			slashCommands: [],
			branchPending: true,
			...extra,
			createSession: async options => {
				const created = stubResult({ manager, profiles, settings: options.settings });
				stub = created;
				return created.result;
			},
		});
	const owned = await open(new Map([["fast", {}]]), { modelPattern: "openai/gpt-4o" });
	expect(owned.applyPublishedForkProfile).toBeUndefined();
	expect(stub?.calls.profiles).toEqual([]);
	await owned.releaseResources();
	const missing = await open(new Map());
	expect(missing.applyPublishedForkProfile).toBeDefined();
	expect(await missing.applyPublishedForkProfile!()).toContain("Could not apply the default model profile (fast)");
	expect(stub?.calls.profiles).toEqual([]);
	await missing.releaseResources();
});
