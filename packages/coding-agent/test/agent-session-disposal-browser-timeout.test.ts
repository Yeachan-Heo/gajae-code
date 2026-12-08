import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@gajae-code/agent-core";
import { getBundledModel } from "@gajae-code/ai";
import { ModelRegistry } from "@gajae-code/coding-agent/config/model-registry";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import { AgentSession, isSessionDisposalIncompleteError } from "@gajae-code/coding-agent/session/agent-session";
import { AuthStorage } from "@gajae-code/coding-agent/session/auth-storage";
import { SessionManager } from "@gajae-code/coding-agent/session/session-manager";
import * as tabSupervisor from "@gajae-code/coding-agent/tools/browser/tab-supervisor";
import { logger, TempDir } from "@gajae-code/utils";

describe("AgentSession disposal with browser tab release timeout", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let session: AgentSession;
	let releaseTabs: Mock<typeof tabSupervisor.releaseTabsForOwner>;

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
		releaseTabs = vi.spyOn(tabSupervisor, "releaseTabsForOwner").mockResolvedValue(0);
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await session.dispose().catch(() => {});
		authStorage.close();
		tempDir.removeSync();
	});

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
