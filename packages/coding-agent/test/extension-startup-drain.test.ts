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

async function createDrainSession() {
	const { agentDir, cwd } = await workspace();
	const authStorage = await AuthStorage.create(path.join(agentDir, "auth.db"));
	cleanups.push(async () => authStorage.close());
	authStorage.setRuntimeApiKey("anthropic", "test-key");
	const startEntered = Promise.withResolvers<void>();
	const releaseStart = Promise.withResolvers<void>();
	const handlerSettled = Promise.withResolvers<void>();
	let startFinished = false;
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
		releaseStart.resolve();
		await session.dispose().catch(() => {});
	});
	session.registerToolSessionCleanup(() => {
		cleanupRan = true;
	});
	return {
		session,
		startEntered,
		releaseStart,
		handlerSettled,
		state: () => ({ startFinished, cleanupRan, extensionResourcesReleased }),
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
	expect(await isStillPending(Promise.allSettled([disposing, joining]))).toBe(true);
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
