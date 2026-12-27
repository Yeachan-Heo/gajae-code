import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@gajae-code/agent-core";
import { getBundledModel } from "@gajae-code/ai";
import { ModelRegistry } from "@gajae-code/coding-agent/config/model-registry";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import * as evalOwnerCleanup from "@gajae-code/coding-agent/eval/owner-cleanup";
import { AgentSession } from "@gajae-code/coding-agent/session/agent-session";
import { AuthStorage } from "@gajae-code/coding-agent/session/auth-storage";
import { SessionManager } from "@gajae-code/coding-agent/session/session-manager";
import type { BrowserReleaseTabOptions } from "@gajae-code/coding-agent/tools/browser/owner-cleanup";
import * as browserOwnerCleanup from "@gajae-code/coding-agent/tools/browser/owner-cleanup";
import { TempDir } from "@gajae-code/utils";

// Session teardown reaches these handlers through the lazy cleanup registries, so
// the heavy modules are imported after wrapping their registration calls. The
// captures still receive the real exported release functions, letting every test
// assert teardown reaches those functions with the right owner and arguments.
const releaseTabs = vi.fn<(ownerId: string | null | undefined, opts?: BrowserReleaseTabOptions) => Promise<number>>();
const disposeKernels = vi.fn<(ownerId: string) => Promise<void>>();
const disposeVms = vi.fn<(ownerId: string) => Promise<void>>();

const registerPythonKernelOwnerDisposer = evalOwnerCleanup.registerPythonKernelOwnerDisposer;
const registerVmContextOwnerDisposer = evalOwnerCleanup.registerVmContextOwnerDisposer;
const registerBrowserTabOwnerCleanup = browserOwnerCleanup.registerBrowserTabOwnerCleanup;
const pythonRegistration = vi
	.spyOn(evalOwnerCleanup, "registerPythonKernelOwnerDisposer")
	.mockImplementation(() => registerPythonKernelOwnerDisposer(ownerId => disposeKernels(ownerId)));
const vmRegistration = vi
	.spyOn(evalOwnerCleanup, "registerVmContextOwnerDisposer")
	.mockImplementation(() => registerVmContextOwnerDisposer(ownerId => disposeVms(ownerId)));
const browserRegistration = vi
	.spyOn(browserOwnerCleanup, "registerBrowserTabOwnerCleanup")
	.mockImplementation(handlers =>
		registerBrowserTabOwnerCleanup({
			...handlers,
			releaseTabsForOwner: (ownerId, opts) => releaseTabs(ownerId, opts),
		}),
	);

const pyExecutor = await import("@gajae-code/coding-agent/eval/py/executor");
const contextManager = await import("@gajae-code/coding-agent/eval/js/context-manager");
const tabSupervisor = await import("@gajae-code/coding-agent/tools/browser/tab-supervisor");

expect(pythonRegistration).toHaveBeenCalledTimes(1);
expect(pythonRegistration.mock.calls[0]?.[0]).toBe(pyExecutor.disposeKernelSessionsByOwner);
expect(vmRegistration).toHaveBeenCalledTimes(1);
expect(vmRegistration.mock.calls[0]?.[0]).toBe(contextManager.disposeVmContextsByOwner);
expect(browserRegistration).toHaveBeenCalledTimes(1);
expect(browserRegistration.mock.calls[0]?.[0].releaseTabsForOwner).toBe(tabSupervisor.releaseTabsForOwner);
pythonRegistration.mockRestore();
vmRegistration.mockRestore();
browserRegistration.mockRestore();

const disposeOwnedPythonKernels = pyExecutor.disposeKernelSessionsByOwner;

describe("AgentSession.disposeChildSubprocesses (#698 signal teardown)", () => {
	let tempDir: TempDir | undefined;
	let authStorage: AuthStorage | undefined;
	let session: AgentSession | undefined;
	let sessionManager: SessionManager;

	beforeEach(async () => {
		tempDir = TempDir.createSync("@gjc-signal-teardown-");
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		authStorage.setRuntimeApiKey("anthropic", "test-key");
		const modelRegistry = new ModelRegistry(authStorage);
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled anthropic model to exist");
		const agent = new Agent({
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
		});
		sessionManager = SessionManager.inMemory();
		session = new AgentSession({ agent, sessionManager, settings: Settings.isolated(), modelRegistry });

		releaseTabs.mockReset();
		releaseTabs.mockResolvedValue(0);
		disposeKernels.mockReset();
		disposeKernels.mockResolvedValue(undefined);
		disposeVms.mockReset();
		disposeVms.mockResolvedValue(undefined);
	});

	afterAll(() => {
		evalOwnerCleanup.registerPythonKernelOwnerDisposer(pyExecutor.disposeKernelSessionsByOwner);
		evalOwnerCleanup.registerVmContextOwnerDisposer(contextManager.disposeVmContextsByOwner);
		browserOwnerCleanup.registerBrowserTabOwnerCleanup({
			releaseTabsForOwner: tabSupervisor.releaseTabsForOwner,
			expireBrowserReleaseForOwner: tabSupervisor.expireBrowserReleaseForOwner,
			listTabsForGc: tabSupervisor.listTabsForGc,
			releaseTabIfGcEligible: tabSupervisor.releaseTabIfGcEligible,
		});
	});

	afterEach(async () => {
		// Ensure the spies resolve so the dispose() teardown below can't hang on a
		// deliberately-stalled mock left over from the boundedness test.
		releaseTabs.mockResolvedValue(0);
		disposeKernels.mockResolvedValue(undefined);
		disposeVms.mockResolvedValue(undefined);
		await session?.dispose();
		session = undefined;
		authStorage?.close();
		authStorage = undefined;
		tempDir?.removeSync();
		tempDir = undefined;
		vi.restoreAllMocks();
	});

	it("releases the session's browser tabs (force-kill) and Python/JS kernels", async () => {
		await session!.disposeChildSubprocesses();

		expect(releaseTabs).toHaveBeenCalledTimes(1);
		expect(releaseTabs).toHaveBeenCalledWith(sessionManager.getSessionId(), { kill: true });
		expect(disposeKernels).toHaveBeenCalledTimes(1);
		expect(disposeVms).toHaveBeenCalledTimes(1);
		// Browser and eval kernels share no owner id, but both teardowns must fire.
		expect(disposeKernels.mock.calls[0]?.[0]).toBe(disposeVms.mock.calls[0]?.[0]);
	});

	it("aborts and joins a live Python invocation before signal teardown completes", async () => {
		const pythonStarted = Promise.withResolvers<void>();
		const kernelCleanupCompleted = Promise.withResolvers<void>();
		const releaseCompletion = Promise.withResolvers<void>();
		const executePython = pyExecutor.executePython;
		vi.spyOn(pyExecutor, "executePython").mockImplementation(async (code, options) => {
			const result = await executePython(code, options);
			await releaseCompletion.promise;
			return result;
		});
		disposeKernels.mockImplementation(async (ownerId: string) => {
			await disposeOwnedPythonKernels(ownerId);
			kernelCleanupCompleted.resolve();
		});
		const execution = session!.executePython(
			"import time; print('signal-ready', flush=True); time.sleep(60)",
			chunk => {
				if (chunk.includes("signal-ready")) pythonStarted.resolve();
			},
		);
		await pythonStarted.promise;
		let executionSettled = false;
		void execution.then(
			() => {
				executionSettled = true;
			},
			() => {
				executionSettled = true;
			},
		);

		let teardownSettled = false;
		const teardown = session!.disposeChildSubprocesses().then(() => {
			teardownSettled = true;
		});
		try {
			await kernelCleanupCompleted.promise;
			await Bun.sleep(0);
			expect(teardownSettled).toBe(false);
			expect(executionSettled).toBe(false);
			expect(session!.isEvalRunning).toBe(true);
			releaseCompletion.resolve();
			await teardown;
			expect(executionSettled).toBe(true);
			expect(session!.isEvalRunning).toBe(false);
			expect((await execution).cancelled).toBe(true);
		} finally {
			releaseCompletion.resolve();
			await Promise.allSettled([teardown, execution]);
		}
	}, 15000);

	it("is idempotent across repeated calls", async () => {
		await session!.disposeChildSubprocesses();
		await session!.disposeChildSubprocesses();

		expect(releaseTabs).toHaveBeenCalledTimes(2);
		expect(disposeKernels).toHaveBeenCalledTimes(2);
		expect(disposeVms).toHaveBeenCalledTimes(2);
	});

	it("returns within the time box even when a teardown step hangs", async () => {
		releaseTabs.mockReturnValue(new Promise<number>(() => {}));

		const start = Date.now();
		await session!.disposeChildSubprocesses(20);
		const elapsed = Date.now() - start;

		expect(elapsed).toBeLessThan(2_000);
		// The non-hanging steps still ran.
		expect(disposeKernels).toHaveBeenCalledTimes(1);
		expect(disposeVms).toHaveBeenCalledTimes(1);
	});

	it("never rejects when a teardown step throws", async () => {
		disposeKernels.mockRejectedValue(new Error("kernel shutdown boom"));

		await expect(session!.disposeChildSubprocesses()).resolves.toBeUndefined();
		expect(releaseTabs).toHaveBeenCalledTimes(1);
		expect(disposeVms).toHaveBeenCalledTimes(1);
	});

	it("drains tool-registered cleanups so a non-eval owner is not orphaned on signal exit", async () => {
		// A session Python REPL owns its kernel under `python:<session-id>`, deliberately
		// distinct from the session eval owner. Before signal teardown drained tool cleanups,
		// Ctrl-C left that tool-owned subprocess running.
		const pythonOwner = "python:session-1";
		const reaped: string[] = [];
		session!.registerToolSessionCleanup(async () => {
			reaped.push(pythonOwner);
		});

		await session!.disposeChildSubprocesses();

		expect(reaped).toEqual([pythonOwner]);
		// The Python REPL owner is not the eval owner targeted by built-in disposal.
		expect(disposeKernels.mock.calls[0]?.[0]).not.toBe(pythonOwner);
	});

	it("drains transition-registered cleanups, which is where the SDK actually puts tool cleanups", async () => {
		// The SDK binds a tool's `registerSessionCleanup` to
		// registerToolSessionTransitionCleanup (sdk/session.ts), so a discoverable
		// builtin session Python REPL (`python:<session-id>`) lands in the TRANSITION
		// set, not the one registerToolSessionCleanup fills. Draining only the latter
		// passed every test while still orphaning the kernel on Ctrl-C in production.
		const pythonOwner = "python:session-2";
		const reaped: string[] = [];
		session!.registerToolSessionTransitionCleanup(async () => {
			reaped.push(pythonOwner);
		});

		await session!.disposeChildSubprocesses();

		expect(reaped).toEqual([pythonOwner]);
	});

	it("drains both cleanup sets on a single signal teardown", async () => {
		const order: string[] = [];
		session!.registerToolSessionCleanup(() => {
			order.push("direct");
		});
		session!.registerToolSessionTransitionCleanup(() => {
			order.push("transition");
		});

		await session!.disposeChildSubprocesses();

		expect(order.sort()).toEqual(["direct", "transition"]);
	});

	it("stays inside the time box when a transition cleanup hangs", async () => {
		session!.registerToolSessionTransitionCleanup(() => new Promise<void>(() => {}));

		const start = Date.now();
		await session!.disposeChildSubprocesses(20);

		expect(Date.now() - start).toBeLessThan(2_000);
		expect(disposeKernels).toHaveBeenCalledTimes(1);
	});

	it("does not double-run a tool cleanup that graceful dispose already drained", async () => {
		let runs = 0;
		session!.registerToolSessionCleanup(() => {
			runs += 1;
		});

		await session!.disposeChildSubprocesses();
		await session!.disposeChildSubprocesses();

		expect(runs).toBe(1);
	});

	it("stays inside the time box when a tool cleanup hangs", async () => {
		session!.registerToolSessionCleanup(() => new Promise<void>(() => {}));

		const start = Date.now();
		await session!.disposeChildSubprocesses(20);

		expect(Date.now() - start).toBeLessThan(2_000);
		expect(disposeKernels).toHaveBeenCalledTimes(1);
	});

	it("never rejects when a tool cleanup throws", async () => {
		session!.registerToolSessionCleanup(() => {
			throw new Error("Python REPL kernel dispose boom");
		});

		await expect(session!.disposeChildSubprocesses()).resolves.toBeUndefined();
		expect(disposeKernels).toHaveBeenCalledTimes(1);
	});
});
