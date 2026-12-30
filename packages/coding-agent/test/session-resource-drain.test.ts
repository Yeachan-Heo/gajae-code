import { afterAll, afterEach, beforeAll, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { getBundledModel } from "@gajae-code/ai";
import { Settings } from "../src/config/settings";
import { ExtensionRuntime } from "../src/extensibility/extensions/loader";
import type { ExtensionFactory, LoadExtensionsResult } from "../src/extensibility/extensions/types";
import { AgentRegistry } from "../src/registry/agent-registry";
import { type CreateAgentSessionOptions, createAgentSession } from "../src/sdk";
import { SDK_BROKER_AUTOSTART_ENV } from "../src/sdk/broker/ensure";
import { SessionDisposalIncompleteError } from "../src/session/agent-session";
import { AuthStorage } from "../src/session/auth-storage";
import { SessionManager } from "../src/session/session-manager";

// Sessions here start SDK hosts that register with the broker for their agent
// dir, which autostarts a detached broker that outlives this file. Nothing here
// uses the broker, so run in attach-only mode where registration is a logged no-op.
const previousBrokerAutostart = process.env[SDK_BROKER_AUTOSTART_ENV];
beforeAll(() => {
	process.env[SDK_BROKER_AUTOSTART_ENV] = "0";
});
afterAll(() => {
	if (previousBrokerAutostart === undefined) delete process.env[SDK_BROKER_AUTOSTART_ENV];
	else process.env[SDK_BROKER_AUTOSTART_ENV] = previousBrokerAutostart;
});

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

async function createOwnedSession(overrides: Partial<CreateAgentSessionOptions> = {}) {
	const { agentDir, cwd } = await workspace();
	const agentRegistry = new AgentRegistry();
	const agentId = overrides.agentId ?? "owned-session";
	const { session } = await createAgentSession({
		cwd,
		agentDir,
		agentId,
		agentRegistry,
		model: getBundledModel("anthropic", "claude-sonnet-4-5"),
		sessionManager: SessionManager.inMemory(cwd),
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
		...overrides,
	});
	cleanups.push(async () => {
		await session.dispose().catch(() => {});
	});
	return { session, agentId, agentRegistry, agentDir, cwd };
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

test("graceful dispose preserves transition order while a late signal starts direct cleanup once", async () => {
	const cleanupEntered = Promise.withResolvers<void>();
	const releaseCleanup = Promise.withResolvers<void>();
	const directEntered = Promise.withResolvers<void>();
	const order: string[] = [];
	let cleanupRuns = 0;
	let directRuns = 0;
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
		directRuns += 1;
		order.push("direct.cleanup");
		directEntered.resolve();
	});
	const disposing = harness.session.dispose();
	await cleanupEntered.promise;
	const started = Date.now();
	const teardown = harness.session.disposeChildSubprocesses(25);
	await directEntered.promise;
	expect(order).toEqual(["transition.cleanup", "direct.cleanup"]);
	await teardown;
	expect(Date.now() - started).toBeLessThan(2_000);
	expect(cleanupRuns).toBe(1);
	expect(directRuns).toBe(1);
	expect(disposeRegistry).not.toHaveBeenCalled();
	expect(await isStillPending(disposing)).toBe(true);
	expect(harness.state().extensionResourcesReleased).toBe(false);

	await harness.session.disposeChildSubprocesses(25);
	expect(order).toEqual(["transition.cleanup", "direct.cleanup"]);
	expect(directRuns).toBe(1);
	expect(disposeRegistry).not.toHaveBeenCalled();

	releaseCleanup.resolve();
	await disposing;
	expect(cleanupRuns).toBe(1);
	expect(directRuns).toBe(1);
	expect(disposeRegistry).toHaveBeenCalledTimes(1);
	expect(order).toEqual(["transition.cleanup", "direct.cleanup", "registry.dispose"]);
});

test("graceful dispose lets transition cleanups unregister direct cleanups before the direct snapshot", async () => {
	const order: string[] = [];
	const harness = await createSessionWithExtension(
		() => {},
		() => {},
	);
	vi.spyOn(harness.session.modelRegistry, "dispose").mockImplementation(async () => {
		order.push("registry.dispose");
	});
	let unregisterDirect: (() => void) | undefined;
	harness.session.registerToolSessionTransitionCleanup(() => {
		order.push("transition.cleanup");
		unregisterDirect?.();
	});
	unregisterDirect = harness.session.registerToolSessionCleanup(() => {
		order.push("direct.cleanup");
	});

	await harness.session.dispose();

	expect(order).toEqual(["transition.cleanup", "registry.dispose"]);
});

test("late signal starts a failing direct cleanup whose error still reaches graceful dispose", async () => {
	const transitionEntered = Promise.withResolvers<void>();
	const releaseTransition = Promise.withResolvers<void>();
	const directEntered = Promise.withResolvers<void>();
	const releaseDirect = Promise.withResolvers<void>();
	const cleanupFailure = new Error("direct cleanup boom");
	const order: string[] = [];
	let directRuns = 0;
	const harness = await createSessionWithExtension(
		() => {},
		() => {
			releaseTransition.resolve();
			releaseDirect.resolve();
		},
		{ expectedDisposeFailureMessage: "tool session cleanups" },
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
		directRuns += 1;
		order.push("direct.cleanup.start");
		directEntered.resolve();
		await releaseDirect.promise;
		order.push("direct.cleanup.end");
		throw cleanupFailure;
	});

	const disposing = harness.session.dispose();
	await transitionEntered.promise;
	const teardown = harness.session.disposeChildSubprocesses(25);
	await directEntered.promise;
	expect(directRuns).toBe(1);
	await teardown;
	expect(disposeRegistry).not.toHaveBeenCalled();

	releaseDirect.resolve();
	await Bun.sleep(0);
	expect(disposeRegistry).not.toHaveBeenCalled();
	expect(await isStillPending(disposing)).toBe(true);

	releaseTransition.resolve();
	const disposeError = await disposing.catch((error: unknown) => error);
	expect(disposeError).toBeInstanceOf(AggregateError);
	expect((disposeError as AggregateError).message).toContain("tool session cleanups");
	expect((disposeError as AggregateError).errors).toHaveLength(1);
	expect(directRuns).toBe(1);
	expect(disposeRegistry).toHaveBeenCalledTimes(1);
	expect(order).toEqual([
		"transition.cleanup.start",
		"direct.cleanup.start",
		"direct.cleanup.end",
		"transition.cleanup.end",
		"registry.dispose",
	]);
});

test("signal teardown rejects cleanup registered after its snapshot before graceful dispose joins", async () => {
	const cleanupEntered = Promise.withResolvers<void>();
	const releaseCleanup = Promise.withResolvers<void>();
	const order: string[] = [];
	let lateRuns = 0;
	const harness = await createSessionWithExtension(
		() => {},
		() => releaseCleanup.resolve(),
	);
	const disposeRegistry = vi.spyOn(harness.session.modelRegistry, "dispose").mockImplementation(async () => {
		order.push("registry.dispose");
	});
	harness.session.registerToolSessionCleanup(async () => {
		order.push("tool.cleanup.start");
		cleanupEntered.resolve();
		await releaseCleanup.promise;
		order.push("tool.cleanup.end");
	});

	const teardown = harness.session.disposeChildSubprocesses();
	await cleanupEntered.promise;
	expect(() =>
		harness.session.registerToolSessionCleanup(() => {
			lateRuns += 1;
			order.push("late.cleanup");
		}),
	).toThrow("Cannot register tool cleanup after signal teardown has started.");
	expect(() => harness.session.registerToolSessionTransitionCleanup(() => {})).toThrow(
		"Cannot register tool transition cleanup after signal teardown has started.",
	);

	const disposing = harness.session.dispose();
	expect(await isStillPending(disposing)).toBe(true);
	expect(disposeRegistry).not.toHaveBeenCalled();

	releaseCleanup.resolve();
	await Promise.all([teardown, disposing]);
	expect(lateRuns).toBe(0);
	expect(disposeRegistry).toHaveBeenCalledTimes(1);
	expect(order).toEqual(["tool.cleanup.start", "tool.cleanup.end", "registry.dispose"]);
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
	expect(disposeRegistry).not.toHaveBeenCalled();
	expect(order).toEqual(["tool.cleanup.1"]);

	await harness.session.dispose();
	expect(cleanupRuns).toBe(2);
	expect(disposeRegistry).toHaveBeenCalledTimes(1);
	expect(order).toEqual(["tool.cleanup.1", "tool.cleanup.2", "registry.dispose"]);
	expect(harness.state().extensionResourcesReleased).toBe(true);
});

test("graceful dispose closes post-tool resources once after a failed signal cleanup retry", async () => {
	const cleanupFailure = new Error("tool cleanup boom");
	const order: string[] = [];
	let cleanupRuns = 0;
	const harness = await createSessionWithExtension(
		() => {},
		() => {},
		{ expectedDisposeFailureMessage: "tool session cleanups" },
	);
	const disposeRegistry = vi.spyOn(harness.session.modelRegistry, "dispose").mockImplementation(async () => {
		order.push("registry.dispose");
	});
	harness.session.registerToolSessionCleanup(() => {
		cleanupRuns += 1;
		order.push(`tool.cleanup.${cleanupRuns}`);
		throw cleanupFailure;
	});

	await expect(harness.session.disposeChildSubprocesses()).resolves.toBeUndefined();
	expect(cleanupRuns).toBe(1);
	expect(disposeRegistry).not.toHaveBeenCalled();

	const disposeError = await harness.session.dispose().catch((error: unknown) => error);
	expect(disposeError).toBeInstanceOf(AggregateError);
	expect((disposeError as AggregateError).message).toContain("tool session cleanups");
	expect((disposeError as AggregateError).errors).toHaveLength(1);
	expect(cleanupRuns).toBe(2);
	expect(disposeRegistry).toHaveBeenCalledTimes(1);
	expect(order).toEqual(["tool.cleanup.1", "tool.cleanup.2", "registry.dispose"]);

	await harness.session.disposeChildSubprocesses();
	expect(cleanupRuns).toBe(2);
});

test("graceful dispose joining a failing signal run still closes post-tool resources once", async () => {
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

	const teardown = harness.session.disposeChildSubprocesses();
	await cleanupEntered.promise;
	const disposing = harness.session.dispose();
	expect(await isStillPending(disposing)).toBe(true);
	expect(disposeRegistry).not.toHaveBeenCalled();

	releaseCleanup.resolve();
	await expect(teardown).resolves.toBeUndefined();
	const disposeError = await disposing.catch((error: unknown) => error);
	expect(disposeError).toBeInstanceOf(AggregateError);
	expect((disposeError as AggregateError).message).toContain("tool session cleanups");
	expect((disposeError as AggregateError).errors).toHaveLength(1);
	expect(cleanupRuns).toBe(1);
	expect(disposeRegistry).toHaveBeenCalledTimes(1);
	expect(order).toEqual(["tool.cleanup", "registry.dispose"]);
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
	expect(disposeRegistry).not.toHaveBeenCalled();
	expect(order).toEqual(["transition.cleanup.start", "tool.cleanup.1", "transition.cleanup.end"]);
});

test("signal teardown runs a re-registered cleanup that reuses an in-flight callback identity", async () => {
	const firstEntered = Promise.withResolvers<void>();
	const releaseFirst = Promise.withResolvers<void>();
	const secondEntered = Promise.withResolvers<void>();
	const releaseSecond = Promise.withResolvers<void>();
	const order: string[] = [];
	let runs = 0;
	const harness = await createSessionWithExtension(
		() => {},
		() => {
			releaseFirst.resolve();
			releaseSecond.resolve();
		},
	);
	const cleanup = async () => {
		runs += 1;
		const run = runs;
		order.push(`cleanup.${run}.start`);
		if (run === 1) {
			firstEntered.resolve();
			await releaseFirst.promise;
		} else {
			secondEntered.resolve();
			await releaseSecond.promise;
		}
		order.push(`cleanup.${run}.end`);
	};
	const unregister = harness.session.registerToolSessionTransitionCleanup(cleanup);
	const transition = harness.session.newSession();
	void transition.catch(() => {});
	await firstEntered.promise;
	unregister();
	harness.session.registerToolSessionTransitionCleanup(cleanup);

	const teardown = harness.session.disposeChildSubprocesses(25);
	const reRegisteredStarted = await Promise.race([
		secondEntered.promise.then(() => true),
		Bun.sleep(100).then(() => false),
	]);
	expect(reRegisteredStarted).toBe(true);
	expect(runs).toBe(2);
	expect(order).toEqual(["cleanup.1.start", "cleanup.2.start"]);
	await teardown;

	releaseFirst.resolve();
	releaseSecond.resolve();
	await Promise.allSettled([transition]);
	await harness.session.dispose();
	expect(runs).toBe(2);
});

test("signal teardown starts transition cleanup accepted after an in-flight newSession snapshot", async () => {
	const aEntered = Promise.withResolvers<void>();
	const releaseA = Promise.withResolvers<void>();
	const bEntered = Promise.withResolvers<void>();
	const releaseB = Promise.withResolvers<void>();
	const order: string[] = [];
	let aRuns = 0;
	let bRuns = 0;
	const harness = await createSessionWithExtension(
		() => {},
		() => {
			releaseA.resolve();
			releaseB.resolve();
		},
	);
	const disposeRegistry = vi.spyOn(harness.session.modelRegistry, "dispose").mockImplementation(async () => {
		order.push("registry.dispose");
	});
	harness.session.registerToolSessionTransitionCleanup(async () => {
		aRuns += 1;
		order.push("transition.a.start");
		aEntered.resolve();
		await releaseA.promise;
		order.push("transition.a.end");
	});
	const transition = harness.session.newSession();
	void transition.catch(() => {});
	await aEntered.promise;
	harness.session.registerToolSessionTransitionCleanup(async () => {
		bRuns += 1;
		order.push("transition.b.start");
		bEntered.resolve();
		await releaseB.promise;
		order.push("transition.b.end");
	});

	const teardown = harness.session.disposeChildSubprocesses(25);
	await bEntered.promise;
	expect(order).toEqual(["transition.a.start", "transition.b.start"]);
	expect(aRuns).toBe(1);
	expect(bRuns).toBe(1);
	await teardown;
	expect(bRuns).toBe(1);
	expect(disposeRegistry).not.toHaveBeenCalled();

	const disposing = harness.session.dispose();
	expect(await isStillPending(disposing)).toBe(true);
	expect(disposeRegistry).not.toHaveBeenCalled();

	releaseA.resolve();
	await Promise.allSettled([transition]);
	expect(aRuns).toBe(1);
	expect(bRuns).toBe(1);
	expect(disposeRegistry).not.toHaveBeenCalled();
	expect(await isStillPending(disposing)).toBe(true);

	releaseB.resolve();
	await disposing;
	expect(aRuns).toBe(1);
	expect(bRuns).toBe(1);
	expect(disposeRegistry).toHaveBeenCalledTimes(1);
	expect(order).toEqual([
		"transition.a.start",
		"transition.b.start",
		"transition.a.end",
		"transition.b.end",
		"registry.dispose",
	]);
});

test("normal dispose unregisters the agent and closes owned resources once", async () => {
	const { session, agentId, agentRegistry } = await createOwnedSession();
	const disposeRegistry = vi.spyOn(session.modelRegistry, "dispose");
	const closeAuthStorage = vi.spyOn(session.modelRegistry.authStorage, "close");
	const closeSettings = vi.spyOn(session.settings, "close");
	expect(agentRegistry.get(agentId)?.session).toBe(session);

	await session.dispose();
	await session.dispose();

	expect(agentRegistry.get(agentId)).toBeUndefined();
	expect(disposeRegistry).toHaveBeenCalledTimes(1);
	expect(closeAuthStorage).toHaveBeenCalledTimes(1);
	expect(closeSettings).toHaveBeenCalledTimes(1);
});

test("owned resources close only after a running tool cleanup settles", async () => {
	const { session, agentId, agentRegistry } = await createOwnedSession();
	const cleanupEntered = Promise.withResolvers<void>();
	const releaseCleanup = Promise.withResolvers<void>();
	const disposeRegistry = vi.spyOn(session.modelRegistry, "dispose");
	const closeAuthStorage = vi.spyOn(session.modelRegistry.authStorage, "close");
	const closeSettings = vi.spyOn(session.settings, "close");
	session.setDisposeTimeoutForTests(10);
	session.registerToolSessionCleanup(async () => {
		cleanupEntered.resolve();
		await releaseCleanup.promise;
	});
	try {
		const disposing = session.dispose();
		await expect(disposing).rejects.toBeInstanceOf(SessionDisposalIncompleteError);
		await cleanupEntered.promise;
		expect(agentRegistry.get(agentId)).toBeUndefined();
		expect(disposeRegistry).not.toHaveBeenCalled();
		expect(closeAuthStorage).not.toHaveBeenCalled();
		expect(closeSettings).not.toHaveBeenCalled();

		releaseCleanup.resolve();
		await session.awaitDisposeCompletion();
		expect(disposeRegistry).toHaveBeenCalledTimes(1);
		expect(closeAuthStorage).toHaveBeenCalledTimes(1);
		expect(closeSettings).toHaveBeenCalledTimes(1);
	} finally {
		releaseCleanup.resolve();
		await session.awaitDisposeCompletion().catch(() => {});
	}
});

test("createAgentSession cleans up a constructed session when startup fails afterwards", async () => {
	const { agentDir, cwd } = await workspace();
	const agentRegistry = new AgentRegistry();
	const startupFailure = new Error("memory startup boom");
	let startupSession: { isDisposed: boolean } | undefined;
	let peekCount = 0;
	type MemoryBackendService = NonNullable<CreateAgentSessionOptions["runtimeServices"]>["memoryBackend"];
	const memoryBackend = {
		prewarm: async () => {},
		status: () => ({ state: "ready" as const }),
		peek: () => {
			peekCount += 1;
			if (peekCount === 1) return undefined;
			return {
				start: async ({ session }: { session: { isDisposed: boolean } }) => {
					startupSession = session;
					throw startupFailure;
				},
			};
		},
	} as unknown as MemoryBackendService;
	const closeSettings = vi.spyOn(Settings.prototype, "close");
	const closeAuthStorage = vi.spyOn(AuthStorage.prototype, "close");

	await expect(
		createAgentSession({
			cwd,
			agentDir,
			agentId: "startup-failure",
			agentRegistry,
			model: getBundledModel("anthropic", "claude-sonnet-4-5"),
			sessionManager: SessionManager.inMemory(cwd),
			runtimeServices: { memoryBackend },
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
		}),
	).rejects.toBe(startupFailure);

	expect(startupSession?.isDisposed).toBe(true);
	expect(agentRegistry.get("startup-failure")).toBeUndefined();
	expect(closeSettings).toHaveBeenCalledTimes(1);
	expect(closeAuthStorage).toHaveBeenCalledTimes(1);
});

test("dispose leaves a replacement registration intact after ownership is lost", async () => {
	const { session, agentId, agentRegistry } = await createOwnedSession({ agentId: "replaced-after-attach" });
	expect(agentRegistry.get(agentId)?.session).toBe(session);
	const replacement = agentRegistry.register({
		id: agentId,
		displayName: "replacement",
		kind: "main",
		session: null,
	});

	await session.dispose();

	expect(agentRegistry.get(agentId)).toBe(replacement);
	expect(replacement.session).toBeNull();
});

test("an owned resource cleanup failure still runs the remaining cleanup steps", async () => {
	const { session, agentId, agentRegistry } = await createOwnedSession({ agentId: "cleanup-error" });
	const registryFailure = new Error("registry dispose failed");
	const disposeRegistry = vi.spyOn(session.modelRegistry, "dispose").mockRejectedValue(registryFailure);
	const closeAuthStorage = vi.spyOn(session.modelRegistry.authStorage, "close");
	const closeSettings = vi.spyOn(session.settings, "close");

	const disposeError = await session.dispose().catch((error: unknown) => error);

	expect(disposeError).toBeInstanceOf(AggregateError);
	const stepErrors = (disposeError as AggregateError).errors;
	expect(stepErrors).toHaveLength(1);
	expect(stepErrors[0]).toBeInstanceOf(AggregateError);
	expect((stepErrors[0] as AggregateError).message).toBe("Post-tool session cleanup failed.");
	const postToolErrors = (stepErrors[0] as AggregateError).errors;
	expect(postToolErrors).toHaveLength(1);
	expect(postToolErrors[0]).toBeInstanceOf(AggregateError);
	expect((postToolErrors[0] as AggregateError).message).toContain("SDK disposal cleanup failed.");
	expect((postToolErrors[0] as AggregateError).errors).toEqual([registryFailure]);
	expect(disposeRegistry).toHaveBeenCalledTimes(1);
	expect(closeAuthStorage).toHaveBeenCalledTimes(1);
	expect(closeSettings).toHaveBeenCalledTimes(1);
	expect(agentRegistry.get(agentId)).toBeUndefined();
});
