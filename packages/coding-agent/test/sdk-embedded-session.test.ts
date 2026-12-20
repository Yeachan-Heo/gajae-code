import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	createEmbeddedAgentSession,
	type CreateAgentSessionOptions,
	type CreateAgentSessionResult,
	type EmbeddedSessionInitializationError,
} from "../src/sdk";
import { primaryControlSurfaceFor } from "../src/session/primary-control-surface";
import type { SessionManager } from "../src/session/session-manager";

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

function stubManager(options: { cwd: string; closeError?: unknown }) {
	let closeCalls = 0;
	const manager = {
		getCwd: () => options.cwd,
		getArtifactsDir: () => null,
		isManagedDestination: () => false,
		getManagedLegacyLocalMigrationSource: () => null,
		getSessionId: () => "session-id",
		buildSessionContext: () => ({}),
		close: async () => {
			closeCalls++;
			if (options.closeError !== undefined) throw options.closeError;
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
}) {
	const lifecycle = options.lifecycle ?? { generation: 0, transitioning: false, disposed: false };
	const calls = {
		setSlashCommands: [] as unknown[],
		dispose: 0,
		awaitDispose: 0,
		refresh: [] as Array<[string, string | undefined]>,
		toolUI: [] as Array<[unknown, boolean]>,
	};
	const session = {
		sessionLifecycle: lifecycle,
		extensionRunner: undefined,
		sessionManager: options.manager,
		sessionId: "session-id",
		credentialSessionId: "credential-session-id",
		modelRegistry: {
			refresh: async (strategy: string, credentialSessionId?: string) => {
				calls.refresh.push([strategy, credentialSessionId]);
			},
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
	};
	const result = {
		session,
		extensionsResult: {},
		setToolUIContext: (uiContext: unknown, hasUI: boolean) => {
			calls.toolUI.push([uiContext, hasUI]);
		},
		eventBus: {},
	};
	return { result: result as unknown as CreateAgentSessionResult, calls, lifecycle };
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
	await expect(
		createEmbeddedAgentSession({ cwd, agentDir, storage: { persist: false }, createSession }),
	).rejects.toBe(stopped);
	expect(manager?.getSessionFile()).toBeUndefined();
	expect(manager?.getCwd()).toBe(cwd);
});

test("a transcript recorded for another project is refused before construction and its writer is closed", async () => {
	const { root, agentDir, cwd } = await workspace();
	const other = path.join(root, "other-project");
	await fs.mkdir(other, { recursive: true });
	const { manager, closeCalls } = stubManager({ cwd: other });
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
	expect(constructed).toBe(false);
	expect(closeCalls()).toBe(1);
});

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
	const error = await failureOf(
		createEmbeddedAgentSession({ cwd, agentDir, storage: { manager }, createSession }),
	);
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
	const error = await failureOf(
		createEmbeddedAgentSession({ cwd, agentDir, storage: { manager }, createSession }),
	);
	expect(error).toBe(initError);
	expect(stub?.calls.dispose).toBe(1);
	expect(stub?.calls.awaitDispose).toBe(1);
	expect(settingsCloseCalls()).toBe(1);
});

test("independent dispose failures are preserved and the same failure is aggregated once", async () => {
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
		const error = await failureOf(
			createEmbeddedAgentSession({ cwd, agentDir, storage: { manager }, createSession }),
		);
		expect((error as AggregateError).errors).toEqual(
			same ? [initError, disposeError] : [initError, disposeError, requestError],
		);
		expect(stub?.calls.dispose).toBe(1);
		expect(settingsCloseCalls()).toBe(1);
	}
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
		const error = await failureOf(
			createEmbeddedAgentSession({ cwd, agentDir, storage: { manager }, createSession }),
		);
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
