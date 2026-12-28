import { afterEach, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { getBundledModel } from "@gajae-code/ai";
import { Settings } from "../src/config/settings";
import { ExtensionRuntime } from "../src/extensibility/extensions/loader";
import { EXTENSION_HANDLER_TIMEOUT_MS, testSetExtensionHandlerTimeoutMs } from "../src/extensibility/extensions/runner";
import type { ExtensionFactory, LoadExtensionsResult } from "../src/extensibility/extensions/types";
import { initializeExtensions } from "../src/modes/runtime-init";
import { createAgentSession } from "../src/sdk";
import { SessionDisposalIncompleteError } from "../src/session/agent-session";
import { AuthStorage } from "../src/session/auth-storage";
import { SessionManager } from "../src/session/session-manager";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
	testSetExtensionHandlerTimeoutMs(EXTENSION_HANDLER_TIMEOUT_MS);
	vi.restoreAllMocks();
	while (cleanups.length > 0) await cleanups.pop()?.();
});

async function workspace() {
	const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "gjc-startup-drain-")));
	cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
	const agentDir = path.join(root, "agent");
	const cwd = path.join(root, "project");
	await Promise.all([agentDir, cwd].map(directory => fs.mkdir(directory, { recursive: true })));
	return { agentDir, cwd };
}

async function createSessionWithExtension(extension: ExtensionFactory, onCleanup: () => void) {
	const { agentDir, cwd } = await workspace();
	const authStorage = await AuthStorage.create(path.join(agentDir, "auth.db"));
	cleanups.push(async () => authStorage.close());
	authStorage.setRuntimeApiKey("anthropic", "test-key");
	let cleanupRan = false;
	let extensionResourcesReleased = false;
	const preloadedExtensions: LoadExtensionsResult = {
		extensions: [],
		errors: [],
		runtime: new ExtensionRuntime(),
		release: async () => {
			extensionResourcesReleased = true;
		},
	};
	const { session } = await createAgentSession({
		cwd,
		agentDir,
		authStorage,
		model: getBundledModel("anthropic", "claude-sonnet-4-5"),
		sessionManager: SessionManager.inMemory(cwd),
		settings: Settings.isolated({
			"compaction.enabled": false,
			"todo.enabled": false,
		}),
		preloadedExtensions,
		extensions: [extension],
		disableExtensionDiscovery: true,
		enableMCP: false,
		enableLsp: false,
		loadGjcPlugins: false,
		skills: [],
		rules: [],
		contextFiles: [],
		promptTemplates: [],
		slashCommands: [],
		skipPythonPreflight: true,
	});
	cleanups.push(async () => {
		onCleanup();
		await session.dispose().catch(() => {});
	});
	session.registerToolSessionCleanup(() => {
		cleanupRan = true;
	});
	return {
		session,
		state: () => ({ cleanupRan, extensionResourcesReleased }),
	};
}

async function createDrainSession() {
	const startEntered = Promise.withResolvers<void>();
	const releaseStart = Promise.withResolvers<void>();
	const handlerSettled = Promise.withResolvers<void>();
	let startFinished = false;
	const extension: ExtensionFactory = api => {
		api.on("session_start", async () => {
			startEntered.resolve();
			try {
				await releaseStart.promise;
			} finally {
				startFinished = true;
				handlerSettled.resolve();
			}
		});
	};
	const base = await createSessionWithExtension(extension, () => releaseStart.resolve());
	return {
		...base,
		startEntered,
		releaseStart,
		handlerSettled,
		state: () => ({ startFinished, ...base.state() }),
	};
}

async function isStillPending(promise: Promise<unknown>): Promise<boolean> {
	const outcome = await Promise.race([
		promise.then(
			() => "settled" as const,
			() => "settled" as const,
		),
		Bun.sleep(30).then(() => "pending" as const),
	]);
	return outcome === "pending";
}

test("signal and normal disposal share startup settlement before releasing owned resources", async () => {
	const harness = await createDrainSession();
	const cleanup = Promise.withResolvers<void>();
	harness.session.registerToolSessionCleanup(() => cleanup.resolve());
	const initialization = initializeExtensions(harness.session, {
		reportSendError: () => {},
		reportRuntimeError: () => {},
		drainStartupOnDispose: true,
	});
	await harness.startEntered.promise;
	const signal = harness.session.disposeChildSubprocesses();
	try {
		await cleanup.promise;
		const disposing = harness.session.dispose();
		expect(await isStillPending(Promise.race([signal, disposing]))).toBe(true);
		expect(harness.state()).toEqual({ startFinished: false, cleanupRan: true, extensionResourcesReleased: false });
		harness.releaseStart.resolve();
		await Promise.all([initialization, signal, disposing]);
		expect(harness.state()).toEqual({ startFinished: true, cleanupRan: true, extensionResourcesReleased: true });
	} finally {
		harness.releaseStart.resolve();
		await signal;
	}
});

test("opt-in initialization makes direct session disposal wait for an in-flight session_start handler", async () => {
	const harness = await createDrainSession();
	const initialization = initializeExtensions(harness.session, {
		reportSendError: () => {},
		reportRuntimeError: () => {},
		drainStartupOnDispose: true,
	});
	await harness.startEntered.promise;
	const disposing = harness.session.dispose();
	expect(await isStillPending(disposing)).toBe(true);
	expect(harness.state()).toEqual({
		startFinished: false,
		cleanupRan: false,
		extensionResourcesReleased: false,
	});
	harness.releaseStart.resolve();
	await initialization;
	await disposing;
	expect(harness.state()).toEqual({
		startFinished: true,
		cleanupRan: true,
		extensionResourcesReleased: true,
	});
});

test("parallel disposal owners join the same in-flight session_start drain", async () => {
	const harness = await createDrainSession();
	const initialization = initializeExtensions(harness.session, {
		reportSendError: () => {},
		reportRuntimeError: () => {},
		drainStartupOnDispose: true,
	});
	await harness.startEntered.promise;
	const disposing = harness.session.dispose();
	const joining = harness.session.awaitDisposeCompletion();
	expect(await isStillPending(disposing)).toBe(true);
	expect(await isStillPending(joining)).toBe(true);
	expect(harness.state()).toEqual({
		startFinished: false,
		cleanupRan: false,
		extensionResourcesReleased: false,
	});
	harness.releaseStart.resolve();
	await initialization;
	await Promise.all([disposing, joining]);
	expect(harness.state()).toEqual({
		startFinished: true,
		cleanupRan: true,
		extensionResourcesReleased: true,
	});
});

test("opt-in disposal waits for a timed-out session_start handler after public initialization settles", async () => {
	testSetExtensionHandlerTimeoutMs(20);
	const harness = await createDrainSession();
	const initialization = initializeExtensions(harness.session, {
		reportSendError: () => {},
		reportRuntimeError: () => {},
		drainStartupOnDispose: true,
	});
	await harness.startEntered.promise;
	await initialization;
	expect(harness.state()).toEqual({
		startFinished: false,
		cleanupRan: false,
		extensionResourcesReleased: false,
	});
	const disposing = harness.session.dispose();
	expect(await isStillPending(disposing)).toBe(true);
	expect(harness.state()).toEqual({
		startFinished: false,
		cleanupRan: false,
		extensionResourcesReleased: false,
	});
	harness.releaseStart.resolve();
	await disposing;
	expect(harness.state()).toEqual({
		startFinished: true,
		cleanupRan: true,
		extensionResourcesReleased: true,
	});
});

test("opt-in disposal waits for a timed-out session_start function hook", async () => {
	testSetExtensionHandlerTimeoutMs(20);
	const startEntered = Promise.withResolvers<void>();
	const releaseStart = Promise.withResolvers<void>();
	const handlerSettled = Promise.withResolvers<void>();
	let startFinished = false;
	const extension: ExtensionFactory = api => {
		api.registerFunctionHook("session_start", async () => {
			startEntered.resolve();
			try {
				await releaseStart.promise;
			} finally {
				startFinished = true;
				handlerSettled.resolve();
			}
		});
	};
	const harness = await createSessionWithExtension(extension, () => releaseStart.resolve());
	const initialization = initializeExtensions(harness.session, {
		reportSendError: () => {},
		reportRuntimeError: () => {},
		drainStartupOnDispose: true,
	});
	await startEntered.promise;
	await initialization;
	expect({ startFinished, ...harness.state() }).toEqual({
		startFinished: false,
		cleanupRan: false,
		extensionResourcesReleased: false,
	});
	const disposing = harness.session.dispose();
	expect(await isStillPending(disposing)).toBe(true);
	expect({ startFinished, ...harness.state() }).toEqual({
		startFinished: false,
		cleanupRan: false,
		extensionResourcesReleased: false,
	});
	releaseStart.resolve();
	await disposing;
	expect({ startFinished, ...harness.state() }).toEqual({
		startFinished: true,
		cleanupRan: true,
		extensionResourcesReleased: true,
	});
});

test("opt-in disposal drains legacy work started by next() after the outer function hook times out", async () => {
	testSetExtensionHandlerTimeoutMs(100);
	const hookEntered = Promise.withResolvers<void>();
	const releaseNext = Promise.withResolvers<void>();
	const legacyEntered = Promise.withResolvers<void>();
	const releaseLegacy = Promise.withResolvers<void>();
	let hookFinished = false;
	let legacyFinished = false;
	const extension: ExtensionFactory = api => {
		api.registerFunctionHook("session_start", async (_invocation, _capabilities, next) => {
			hookEntered.resolve();
			await releaseNext.promise;
			try {
				await next();
			} finally {
				hookFinished = true;
			}
		});
		api.on("session_start", async () => {
			legacyEntered.resolve();
			try {
				await releaseLegacy.promise;
			} finally {
				legacyFinished = true;
			}
		});
	};
	const harness = await createSessionWithExtension(extension, () => {
		releaseNext.resolve();
		releaseLegacy.resolve();
	});
	const initialization = initializeExtensions(harness.session, {
		reportSendError: () => {},
		reportRuntimeError: () => {},
		drainStartupOnDispose: true,
	});
	await hookEntered.promise;
	await Bun.sleep(30);
	releaseNext.resolve();
	await legacyEntered.promise;
	await initialization;
	expect({ hookFinished, legacyFinished, ...harness.state() }).toEqual({
		hookFinished: false,
		legacyFinished: false,
		cleanupRan: false,
		extensionResourcesReleased: false,
	});
	const disposing = harness.session.dispose();
	expect(await isStillPending(disposing)).toBe(true);
	expect({ legacyFinished, ...harness.state() }).toEqual({
		legacyFinished: false,
		cleanupRan: false,
		extensionResourcesReleased: false,
	});
	releaseLegacy.resolve();
	await disposing;
	expect({ hookFinished, legacyFinished, ...harness.state() }).toEqual({
		hookFinished: true,
		legacyFinished: true,
		cleanupRan: true,
		extensionResourcesReleased: true,
	});
});

test("public dispose deadline leaves startup resources retained until awaitDisposeCompletion finishes", async () => {
	testSetExtensionHandlerTimeoutMs(50);
	const harness = await createDrainSession();
	harness.session.setDisposeTimeoutForTests(10);
	const initialization = initializeExtensions(harness.session, {
		reportSendError: () => {},
		reportRuntimeError: () => {},
		drainStartupOnDispose: true,
	});
	await harness.startEntered.promise;
	const disposing = harness.session.dispose();
	await expect(disposing).rejects.toBeInstanceOf(SessionDisposalIncompleteError);
	await initialization;
	expect(harness.state()).toEqual({
		startFinished: false,
		cleanupRan: false,
		extensionResourcesReleased: false,
	});
	const retained = harness.session.awaitDisposeCompletion();
	expect(await isStillPending(retained)).toBe(true);
	expect(harness.state()).toEqual({
		startFinished: false,
		cleanupRan: false,
		extensionResourcesReleased: false,
	});
	harness.releaseStart.resolve();
	await retained;
	expect(harness.state()).toEqual({
		startFinished: true,
		cleanupRan: true,
		extensionResourcesReleased: true,
	});
});

test("without opt-in, disposal keeps the existing behavior for a timed-out session_start handler", async () => {
	testSetExtensionHandlerTimeoutMs(20);
	const harness = await createDrainSession();
	await initializeExtensions(harness.session, {
		reportSendError: () => {},
		reportRuntimeError: () => {},
	});
	expect(harness.state()).toEqual({
		startFinished: false,
		cleanupRan: false,
		extensionResourcesReleased: false,
	});
	await harness.session.dispose();
	expect(harness.state()).toEqual({
		startFinished: false,
		cleanupRan: true,
		extensionResourcesReleased: true,
	});
	harness.releaseStart.resolve();
	await harness.handlerSettled.promise;
	expect(harness.state()).toEqual({
		startFinished: true,
		cleanupRan: true,
		extensionResourcesReleased: true,
	});
});
