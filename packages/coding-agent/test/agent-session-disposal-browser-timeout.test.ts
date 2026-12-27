import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as childProcess from "node:child_process";
import * as path from "node:path";
import { Agent } from "@gajae-code/agent-core";
import { getBundledModel } from "@gajae-code/ai";
import { ModelRegistry } from "@gajae-code/coding-agent/config/model-registry";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import { AgentSession, isSessionDisposalIncompleteError } from "@gajae-code/coding-agent/session/agent-session";
import { AuthStorage } from "@gajae-code/coding-agent/session/auth-storage";
import { SessionManager } from "@gajae-code/coding-agent/session/session-manager";
import type { BrowserReleaseTabOptions } from "@gajae-code/coding-agent/tools/browser/owner-cleanup";
import * as browserOwnerCleanup from "@gajae-code/coding-agent/tools/browser/owner-cleanup";
import type { TabSession } from "@gajae-code/coding-agent/tools/browser/tab-supervisor";
import type { Process } from "@gajae-code/natives";
import { logger, TempDir } from "@gajae-code/utils";
import { nativeProcessBindings } from "@gajae-code/utils/native-process";
import type { Browser } from "puppeteer-core";
import * as launch from "../src/tools/browser/launch";
import { acquireBrowser, type BrowserHandle } from "../src/tools/browser/registry";

// Session teardown reaches tab release through the lazy owner-cleanup registry,
// so tab-supervisor is imported after wrapping its registration call. The capture
// still receives the real exported release function, and assertions observe
// teardown reaching it with the right owner and arguments.
const releaseTabs = vi.fn<(ownerId: string | null | undefined, opts?: BrowserReleaseTabOptions) => Promise<number>>();
const registerBrowserTabOwnerCleanup = browserOwnerCleanup.registerBrowserTabOwnerCleanup;
const browserRegistration = vi
	.spyOn(browserOwnerCleanup, "registerBrowserTabOwnerCleanup")
	.mockImplementation(handlers =>
		registerBrowserTabOwnerCleanup({
			...handlers,
			releaseTabsForOwner: (ownerId, opts) => releaseTabs(ownerId, opts),
		}),
	);
const tabSupervisor = await import("@gajae-code/coding-agent/tools/browser/tab-supervisor");
expect(browserRegistration).toHaveBeenCalledTimes(1);
const registeredBrowserHandlers = browserRegistration.mock.calls[0]?.[0];
if (!registeredBrowserHandlers) throw new Error("Expected tab-supervisor to register browser cleanup handlers");
expect(registeredBrowserHandlers.releaseTabsForOwner).toBe(tabSupervisor.releaseTabsForOwner);
browserRegistration.mockRestore();
const realReleaseTabsForOwner = registeredBrowserHandlers.releaseTabsForOwner;

afterAll(() => {
	browserOwnerCleanup.registerBrowserTabOwnerCleanup(registeredBrowserHandlers);
});

describe("AgentSession disposal with browser tab release timeout", () => {
	const nativePlatform = Object.getOwnPropertyDescriptor(process, "platform")!;
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let session: AgentSession;

	beforeEach(async () => {
		tempDir = TempDir.createSync("@gjc-disposal-browser-timeout-");
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled model to exist");
		authStorage.setRuntimeApiKey(model.provider, "test-key");
		session = new AgentSession({
			agent: new Agent({
				getApiKey: () => "test-key",
				initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
			}),
			sessionManager: SessionManager.inMemory(tempDir.path()),
			settings: Settings.isolated(),
			modelRegistry: new ModelRegistry(authStorage),
		});
		releaseTabs.mockReset();
		releaseTabs.mockResolvedValue(0);
	});

	afterEach(async () => {
		Object.defineProperty(process, "platform", nativePlatform);
		vi.useRealTimers();
		vi.restoreAllMocks();
		releaseTabs.mockReset();
		releaseTabs.mockImplementation(realReleaseTabsForOwner);
		await session.dispose().catch(() => {});
		tabSupervisor.clearTabsForTest();
		authStorage.close();
		tempDir.removeSync();
	});

	for (const { scenario, platform } of (
		[
			"wedged close",
			"wedged worker",
			"sdk outer",
			"already expired",
			"attached",
			"connected",
			"shared",
			"missing pid",
		] as const
	).flatMap(scenario => ["linux", "win32"].map(platform => ({ scenario, platform })))) {
		it(`expires browser ownership before publishing disposal timeout: ${scenario} (${platform})`, async () => {
			Object.defineProperty(process, "platform", { value: platform, configurable: true });
			releaseTabs.mockReset();
			releaseTabs.mockImplementation(realReleaseTabsForOwner);
			const budget = scenario === "sdk outer" ? 5_000 : scenario === "already expired" ? 0 : 50;
			const shouldKill = ["wedged close", "wedged worker", "sdk outer", "already expired"].includes(scenario);
			session.setDisposeTimeoutForTests(budget);
			const workerDone = Promise.withResolvers<void>();
			const closeDone = Promise.withResolvers<void>();
			const started = Promise.withResolvers<void>();
			const events: string[] = [];
			const exited = Promise.withResolvers<void>();
			const exit = vi.spyOn(process, "exit").mockImplementation(() => {
				events.push("exit");
				exited.resolve();
				return undefined as never;
			});
			const signal = vi.spyOn(process, "kill").mockImplementation(() => {
				events.push("kill");
				return true;
			});
			const taskkill = vi.spyOn(childProcess, "spawnSync").mockReturnValue({
				pid: 1,
				output: [],
				stdout: Buffer.alloc(0),
				stderr: Buffer.alloc(0),
				status: 0,
				signal: null,
			});
			const childKill = vi.fn(() => true);
			const killTree = vi.fn(() => 1);
			vi.spyOn(nativeProcessBindings().Process, "fromPid").mockReturnValue({ killTree } as unknown as Process);
			const disconnect = vi.fn();
			const close = vi.fn(() => {
				if (scenario === "wedged close") started.resolve();
				return closeDone.promise;
			});
			const browser = {
				connected: true,
				process: () =>
					scenario === "missing pid"
						? null
						: { pid: 424242, exitCode: null, signalCode: null, kill: childKill, once: vi.fn() },
				version: vi.fn(async () => "Chrome/test"),
				close,
				disconnect,
			} as unknown as Browser;
			vi.spyOn(launch, "launchHeadlessBrowser").mockResolvedValue({ browser });
			const handle: BrowserHandle = shouldKill
				? await acquireBrowser({ kind: "headless", headless: true }, { cwd: tempDir.path() })
				: {
						key: `disposal:${scenario}`,
						kind:
							scenario === "attached"
								? { kind: "spawned", path: "/external/browser" }
								: scenario === "connected"
									? { kind: "connected", cdpUrl: "http://localhost:9222" }
									: { kind: "headless", headless: true },
						browser,
						pid: 424242,
						refCount: scenario === "shared" ? 2 : 1,
						stealth: { browserSession: null, override: null },
					};
			handle.refCount = scenario === "shared" ? 2 : 1;
			const handlers = new Set<(message: { type: string }) => void>();
			const tab = {
				name: `disposal:${scenario}`,
				ownerId: session.sessionManager.getSessionId(),
				browser: handle,
				state: "alive",
				kindTag: handle.kind.kind,
				pending: new Map(),
				worker: {
					send: () =>
						queueMicrotask(() => {
							for (const handler of handlers) handler({ type: "closed" });
						}),
					onMessage: (handler: (message: { type: string }) => void) => {
						handlers.add(handler);
						return () => handlers.delete(handler);
					},
					terminate: () => {
						if (scenario === "wedged close") return Promise.resolve();
						started.resolve();
						return workerDone.promise;
					},
				},
			} as unknown as TabSession;
			tabSupervisor.setTabForTest(tab);
			if (scenario === "shared") {
				tabSupervisor.setTabForTest({ ...tab, name: "other-owner", ownerId: "other-session" });
			}
			vi.useFakeTimers();
			try {
				let disposing: Promise<unknown>;
				if (scenario === "sdk outer") {
					session.getSdkCommandContextForTests().shutdown();
					disposing = exited.promise;
				} else {
					disposing = session.dispose().catch(error => {
						events.push("timeout");
						return error;
					});
				}
				if (scenario !== "already expired") await started.promise;
				vi.advanceTimersByTime(budget);
				// These effects must already be synchronous, before the timeout promise publishes.
				expect(handle.refCount).toBe(scenario === "shared" ? 1 : 0);
				if (shouldKill) {
					expect(killTree).toHaveBeenCalledTimes(1);
					expect(killTree).toHaveBeenCalledWith(9);
					expect(taskkill).not.toHaveBeenCalled();
					expect(signal).not.toHaveBeenCalled();
					expect(events).toEqual([]);
				} else {
					expect(signal).not.toHaveBeenCalled();
					expect(taskkill).not.toHaveBeenCalled();
					expect(killTree).not.toHaveBeenCalled();
					expect(childKill).not.toHaveBeenCalled();
				}
				if (scenario === "attached" || scenario === "connected") {
					expect(disconnect).toHaveBeenCalledTimes(1);
					expect(close).not.toHaveBeenCalled();
				}
				const result = await disposing;
				if (scenario === "sdk outer") expect(exit).toHaveBeenCalledWith(0);
				else expect(isSessionDisposalIncompleteError(result)).toBe(true);
				if (shouldKill) {
					const published = scenario === "sdk outer" ? "exit" : "timeout";
					expect(events).toEqual([published]);
				}
			} finally {
				workerDone.resolve();
				closeDone.resolve();
				vi.useRealTimers();
				await session.awaitDisposeCompletion();
			}
			// Normal async release must reuse the emergency claim, not consume another owner's ref.
			expect(handle.refCount).toBe(scenario === "shared" ? 1 : 0);
			expect(close).toHaveBeenCalledTimes(
				scenario === "attached" || scenario === "connected" || scenario === "shared" ? 0 : 1,
			);
			if (scenario === "shared") expect(tabSupervisor.getTab("other-owner")).toBeDefined();
		});
	}

	it("handles browser tab release timeout gracefully during session dispose", async () => {
		session.setDisposeTimeoutForTests(50);
		releaseTabs.mockReturnValue(Promise.withResolvers<number>().promise);
		const error = await session.dispose().catch(error => error);
		expect(isSessionDisposalIncompleteError(error)).toBe(true);
		expect(error.message).toContain("browser tab release");
	});

	it("passes dispose deadline to releaseTabsForOwner", async () => {
		await session.dispose();
		expect(releaseTabs).toHaveBeenCalledWith(session.sessionManager.getSessionId(), {
			deadlineAt: expect.any(Number),
		});
	});

	it("SDK shutdown handler is resilient to SessionDisposalIncompleteError", async () => {
		const failure = new Error("unexpected disposal failure");
		vi.spyOn(session, "dispose").mockRejectedValue(failure);
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const exited = Promise.withResolvers<void>();
		const exit = vi.spyOn(process, "exit").mockImplementation(() => {
			exited.resolve();
			return undefined as never;
		});
		session.getSdkCommandContextForTests().shutdown();
		expect(exit).not.toHaveBeenCalled();
		await exited.promise;
		expect(warn).toHaveBeenCalledWith("SDK shutdown: session disposal failed", { error: String(failure) });
		expect(exit).toHaveBeenCalledWith(0);
	});

	it("dispose respects browser tab release deadline during long shutdown", async () => {
		session.setDisposeTimeoutForTests(100);
		const start = Date.now();
		await session.dispose();
		const deadline = releaseTabs.mock.calls[0]?.[1]?.deadlineAt;
		expect(deadline).toBeGreaterThanOrEqual(start);
		expect(deadline).toBeLessThanOrEqual(Date.now() + 100);
	});

	it("SDK shutdown handler catches SessionDisposalIncompleteError with hanging browser tab", async () => {
		session.setDisposeTimeoutForTests(50);
		releaseTabs.mockReturnValue(Promise.withResolvers<number>().promise);
		const dispose = session.dispose.bind(session);
		const failure = Promise.withResolvers<unknown>();
		vi.spyOn(session, "dispose").mockImplementation(() => {
			const result = dispose();
			void result.catch(failure.resolve);
			return result;
		});
		const exited = Promise.withResolvers<void>();
		const exit = vi.spyOn(process, "exit").mockImplementation(() => {
			exited.resolve();
			return undefined as never;
		});
		session.getSdkCommandContextForTests().shutdown();
		expect(exit).not.toHaveBeenCalled();
		await exited.promise;
		const error = await failure.promise;
		expect(isSessionDisposalIncompleteError(error)).toBe(true);
		expect(String(error)).toContain("browser tab release");
		expect(exit).toHaveBeenCalledWith(0);
	});

	it("SDK shutdown handler awaits disposal before exiting (regression test)", async () => {
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<number>();
		releaseTabs.mockImplementation(() => {
			started.resolve();
			return release.promise;
		});
		const exited = Promise.withResolvers<void>();
		const exit = vi.spyOn(process, "exit").mockImplementation(() => {
			exited.resolve();
			return undefined as never;
		});
		try {
			session.getSdkCommandContextForTests().shutdown();
			await started.promise;
			expect(exit).not.toHaveBeenCalled();
			release.resolve(0);
			await exited.promise;
			expect(exit).toHaveBeenCalledWith(0);
		} finally {
			release.resolve(0);
		}
	});

	it("SDK shutdown exits at its outer deadline even when disposal never settles", async () => {
		vi.spyOn(session, "dispose").mockReturnValue(Promise.withResolvers<void>().promise);
		const timer = vi.spyOn(globalThis, "setTimeout");
		const cleared = vi.spyOn(globalThis, "clearTimeout");
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const exited = Promise.withResolvers<void>();
		const exit = vi.spyOn(process, "exit").mockImplementation(() => {
			exited.resolve();
			return undefined as never;
		});
		session.getSdkCommandContextForTests().shutdown();
		expect(exit).not.toHaveBeenCalled();
		const deadline = timer.mock.calls.find(call => call[1] === 5_000);
		expect(deadline).toBeDefined();
		deadline![0]();
		await exited.promise;
		expect(warn).toHaveBeenCalledWith("SDK shutdown: session disposal failed", {
			error: "Error: SDK shutdown deadline exceeded",
		});
		expect(cleared).toHaveBeenCalled();
		expect(exit).toHaveBeenCalledWith(0);
	});
});
