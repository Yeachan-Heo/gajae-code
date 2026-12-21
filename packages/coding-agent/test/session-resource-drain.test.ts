import { afterEach, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { getBundledModel } from "@gajae-code/ai";
import { Settings } from "../src/config/settings";
import { ExtensionRuntime } from "../src/extensibility/extensions/loader";
import type { ExtensionFactory, LoadExtensionsResult } from "../src/extensibility/extensions/types";
import { createAgentSession } from "../src/sdk";
import { SessionDisposalIncompleteError } from "../src/session/agent-session";
import { AuthStorage } from "../src/session/auth-storage";
import { SessionManager } from "../src/session/session-manager";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
	vi.restoreAllMocks();
	while (cleanups.length > 0) await cleanups.pop()?.();
});

async function workspace() {
	const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "gjc-session-resource-drain-")));
	cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
	const agentDir = path.join(root, "agent");
	const cwd = path.join(root, "project");
	await Promise.all([agentDir, cwd].map(directory => fs.mkdir(directory, { recursive: true })));
	return { agentDir, cwd };
}

async function createSessionWithExtension(
	extension: ExtensionFactory,
	onCleanup: () => void,
	options: { expectedDisposeFailureMessage?: string } = {},
) {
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
		let cleanupError: unknown;
		try {
			await session.dispose();
		} catch (error) {
			cleanupError = error;
		}
		if (options.expectedDisposeFailureMessage !== undefined) {
			expect(cleanupError).toBeInstanceOf(AggregateError);
			expect((cleanupError as AggregateError).message).toContain(options.expectedDisposeFailureMessage);
			return;
		}
		if (cleanupError !== undefined) throw cleanupError;
	});
	session.registerToolSessionCleanup(() => {
		cleanupRan = true;
	});
	return {
		session,
		state: () => ({ cleanupRan, extensionResourcesReleased }),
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

test("owned model registry disposal waits for every registered tool session cleanup", async () => {
	const harness = await createSessionWithExtension(
		() => {},
		() => {},
	);
	const cleanupEntered = Promise.withResolvers<void>();
	const releaseCleanup = Promise.withResolvers<void>();
	const disposeRegistry = vi.spyOn(harness.session.modelRegistry, "dispose");
	harness.session.setDisposeTimeoutForTests(10);
	harness.session.registerToolSessionCleanup(async () => {
		cleanupEntered.resolve();
		await releaseCleanup.promise;
	});
	try {
		const disposing = harness.session.dispose();
		await expect(disposing).rejects.toBeInstanceOf(SessionDisposalIncompleteError);
		await cleanupEntered.promise;
		expect(disposeRegistry).not.toHaveBeenCalled();
		releaseCleanup.resolve();
		await harness.session.awaitDisposeCompletion();
		expect(disposeRegistry).toHaveBeenCalledTimes(1);
	} finally {
		releaseCleanup.resolve();
		await harness.session.awaitDisposeCompletion();
	}
});

test("signal teardown first shares an in-flight tool cleanup and delays post-tool cleanup", async () => {
	const cleanupEntered = Promise.withResolvers<void>();
	const releaseCleanup = Promise.withResolvers<void>();
	const order: string[] = [];
	let cleanupRuns = 0;
	const harness = await createSessionWithExtension(
		() => {},
		() => releaseCleanup.resolve(),
	);
	const disposeRegistry = vi.spyOn(harness.session.modelRegistry, "dispose").mockImplementation(async () => {
		order.push("registry.dispose");
	});
	harness.session.registerToolSessionCleanup(async () => {
		cleanupRuns += 1;
		order.push("tool.cleanup");
		cleanupEntered.resolve();
		await releaseCleanup.promise;
	});

	const teardown = harness.session.disposeChildSubprocesses();
	await cleanupEntered.promise;
	const disposing = harness.session.dispose();
	expect(await isStillPending(disposing)).toBe(true);
	expect(await isStillPending(teardown)).toBe(true);
	expect(cleanupRuns).toBe(1);
	expect(disposeRegistry).not.toHaveBeenCalled();
	expect(harness.state().extensionResourcesReleased).toBe(false);

	releaseCleanup.resolve();
	await Promise.all([teardown, disposing]);
	expect(cleanupRuns).toBe(1);
	expect(disposeRegistry).toHaveBeenCalledTimes(1);
	expect(order).toEqual(["tool.cleanup", "registry.dispose"]);
	expect(harness.state().extensionResourcesReleased).toBe(true);
});

test("graceful dispose first shares an in-flight transition cleanup with a bounded signal teardown", async () => {
	const cleanupEntered = Promise.withResolvers<void>();
	const releaseCleanup = Promise.withResolvers<void>();
	const order: string[] = [];
	let cleanupRuns = 0;
	const harness = await createSessionWithExtension(
		() => {},
		() => releaseCleanup.resolve(),
	);
	const disposeRegistry = vi.spyOn(harness.session.modelRegistry, "dispose").mockImplementation(async () => {
		order.push("registry.dispose");
	});
	harness.session.registerToolSessionTransitionCleanup(async () => {
		cleanupRuns += 1;
		order.push("transition.cleanup");
		cleanupEntered.resolve();
		await releaseCleanup.promise;
	});

	harness.session.registerToolSessionCleanup(() => {
		order.push("direct.cleanup");
	});
	const disposing = harness.session.dispose();
	await cleanupEntered.promise;
	const started = Date.now();
	await harness.session.disposeChildSubprocesses(25);
	expect(order).toEqual(["transition.cleanup"]);
	expect(Date.now() - started).toBeLessThan(2_000);
	expect(cleanupRuns).toBe(1);
	expect(disposeRegistry).not.toHaveBeenCalled();
	expect(await isStillPending(disposing)).toBe(true);
	expect(harness.state().extensionResourcesReleased).toBe(false);

	releaseCleanup.resolve();
	await disposing;
	expect(cleanupRuns).toBe(1);
	expect(disposeRegistry).toHaveBeenCalledTimes(1);
	expect(order).toEqual(["transition.cleanup", "direct.cleanup", "registry.dispose"]);
});

test("duplicate signal teardowns share one in-flight tool cleanup and delay post-tool cleanup", async () => {
	const cleanupEntered = Promise.withResolvers<void>();
	const releaseCleanup = Promise.withResolvers<void>();
	const order: string[] = [];
	let cleanupRuns = 0;
	const harness = await createSessionWithExtension(
		() => {},
		() => releaseCleanup.resolve(),
	);
	const disposeRegistry = vi.spyOn(harness.session.modelRegistry, "dispose").mockImplementation(async () => {
		order.push("registry.dispose");
	});
	harness.session.registerToolSessionCleanup(async () => {
		cleanupRuns += 1;
		order.push("tool.cleanup");
		cleanupEntered.resolve();
		await releaseCleanup.promise;
	});

	const first = harness.session.disposeChildSubprocesses();
	await cleanupEntered.promise;
	const started = Date.now();
	await harness.session.disposeChildSubprocesses(25);
	expect(Date.now() - started).toBeLessThan(2_000);
	expect(cleanupRuns).toBe(1);
	expect(disposeRegistry).not.toHaveBeenCalled();
	expect(await isStillPending(first)).toBe(true);

	releaseCleanup.resolve();
	await first;
	expect(cleanupRuns).toBe(1);
	expect(disposeRegistry).toHaveBeenCalledTimes(1);
	expect(order).toEqual(["tool.cleanup", "registry.dispose"]);
});

test("signal teardown timeout leaves the in-flight cleanup shared with graceful dispose", async () => {
	const cleanupEntered = Promise.withResolvers<void>();
	const releaseCleanup = Promise.withResolvers<void>();
	const order: string[] = [];
	let cleanupRuns = 0;
	const harness = await createSessionWithExtension(
		() => {},
		() => releaseCleanup.resolve(),
	);
	const disposeRegistry = vi.spyOn(harness.session.modelRegistry, "dispose").mockImplementation(async () => {
		order.push("registry.dispose");
	});
	harness.session.registerToolSessionCleanup(async () => {
		cleanupRuns += 1;
		order.push("tool.cleanup");
		cleanupEntered.resolve();
		await releaseCleanup.promise;
	});

	const started = Date.now();
	await harness.session.disposeChildSubprocesses(25);
	expect(Date.now() - started).toBeLessThan(2_000);
	await cleanupEntered.promise;
	expect(cleanupRuns).toBe(1);
	expect(disposeRegistry).not.toHaveBeenCalled();

	const disposing = harness.session.dispose();
	expect(await isStillPending(disposing)).toBe(true);
	expect(cleanupRuns).toBe(1);
	expect(disposeRegistry).not.toHaveBeenCalled();
	expect(harness.state().extensionResourcesReleased).toBe(false);

	releaseCleanup.resolve();
	await disposing;
	expect(cleanupRuns).toBe(1);
	expect(disposeRegistry).toHaveBeenCalledTimes(1);
	expect(order).toEqual(["tool.cleanup", "registry.dispose"]);
});

test("shared cleanup failure propagates to graceful dispose without duplicate callback execution", async () => {
	const cleanupEntered = Promise.withResolvers<void>();
	const releaseCleanup = Promise.withResolvers<void>();
	const cleanupFailure = new Error("tool cleanup boom");
	const order: string[] = [];
	let cleanupRuns = 0;
	const harness = await createSessionWithExtension(
		() => {},
		() => releaseCleanup.resolve(),
		{ expectedDisposeFailureMessage: "tool session cleanups" },
	);
	const disposeRegistry = vi.spyOn(harness.session.modelRegistry, "dispose").mockImplementation(async () => {
		order.push("registry.dispose");
	});
	harness.session.registerToolSessionCleanup(async () => {
		cleanupRuns += 1;
		order.push("tool.cleanup");
		cleanupEntered.resolve();
		await releaseCleanup.promise;
		throw cleanupFailure;
	});

	const disposing = harness.session.dispose();
	await cleanupEntered.promise;
	const teardown = harness.session.disposeChildSubprocesses();
	releaseCleanup.resolve();
	await expect(teardown).resolves.toBeUndefined();
	const disposeError = await disposing.catch((error: unknown) => error);
	expect(disposeError).toBeInstanceOf(AggregateError);
	expect((disposeError as AggregateError).message).toContain("tool session cleanups");
	const cleanupErrors = (disposeError as AggregateError).errors;
	expect(cleanupErrors).toHaveLength(1);
	expect(cleanupErrors[0]).toBeInstanceOf(AggregateError);
	expect((cleanupErrors[0] as AggregateError).message).toBe("Tool session cleanup failed.");
	expect((cleanupErrors[0] as AggregateError).errors).toEqual([cleanupFailure]);
	expect(cleanupRuns).toBe(1);
	expect(disposeRegistry).toHaveBeenCalledTimes(1);
	expect(order).toEqual(["tool.cleanup", "registry.dispose"]);
});

test("failed tool cleanup remains reusable by a later disposal owner after signal teardown", async () => {
	const order: string[] = [];
	let cleanupRuns = 0;
	const harness = await createSessionWithExtension(
		() => {},
		() => {},
	);
	const disposeRegistry = vi.spyOn(harness.session.modelRegistry, "dispose").mockImplementation(async () => {
		order.push("registry.dispose");
	});
	harness.session.registerToolSessionCleanup(() => {
		cleanupRuns += 1;
		order.push(`tool.cleanup.${cleanupRuns}`);
		if (cleanupRuns === 1) throw new Error("tool cleanup boom");
	});

	await expect(harness.session.disposeChildSubprocesses()).resolves.toBeUndefined();
	expect(cleanupRuns).toBe(1);
	expect(disposeRegistry).toHaveBeenCalledTimes(1);

	await harness.session.dispose();
	expect(cleanupRuns).toBe(2);
	expect(disposeRegistry).toHaveBeenCalledTimes(1);
	expect(order).toEqual(["tool.cleanup.1", "registry.dispose", "tool.cleanup.2"]);
	expect(harness.state().extensionResourcesReleased).toBe(true);
});

test("duplicate signal teardown does not retry a failed tool cleanup while transition cleanup is pending", async () => {
	const transitionEntered = Promise.withResolvers<void>();
	const releaseTransition = Promise.withResolvers<void>();
	const releaseRetry = Promise.withResolvers<void>();
	const order: string[] = [];
	let cleanupRuns = 0;
	const harness = await createSessionWithExtension(
		() => {},
		() => {
			releaseTransition.resolve();
			releaseRetry.resolve();
		},
	);
	const disposeRegistry = vi.spyOn(harness.session.modelRegistry, "dispose").mockImplementation(async () => {
		order.push("registry.dispose");
	});
	harness.session.registerToolSessionTransitionCleanup(async () => {
		order.push("transition.cleanup.start");
		transitionEntered.resolve();
		await releaseTransition.promise;
		order.push("transition.cleanup.end");
	});
	harness.session.registerToolSessionCleanup(async () => {
		cleanupRuns += 1;
		order.push(`tool.cleanup.${cleanupRuns}`);
		if (cleanupRuns === 1) throw new Error("tool cleanup boom");
		await releaseRetry.promise;
	});

	const first = harness.session.disposeChildSubprocesses();
	await transitionEntered.promise;
	await Bun.sleep(0);
	expect(cleanupRuns).toBe(1);
	expect(disposeRegistry).not.toHaveBeenCalled();

	await harness.session.disposeChildSubprocesses(25);
	expect(cleanupRuns).toBe(1);
	expect(disposeRegistry).not.toHaveBeenCalled();
	expect(await isStillPending(first)).toBe(true);

	releaseTransition.resolve();
	await first;
	expect(cleanupRuns).toBe(1);
	expect(disposeRegistry).toHaveBeenCalledTimes(1);
	expect(order).toEqual(["transition.cleanup.start", "tool.cleanup.1", "transition.cleanup.end", "registry.dispose"]);
});
