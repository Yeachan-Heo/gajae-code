import { afterEach, describe, expect, it, vi } from "bun:test";
import * as childProcess from "node:child_process";
import type { Process } from "@gajae-code/natives";
import { nativeProcessBindings } from "@gajae-code/utils/native-process";
import type { ToolSession } from "../../src/sdk";
import { __resetDeadTabRecoveryForTest, registerDeadTabRecovery } from "../../src/tools/browser/dead-tab-recovery";
import * as launch from "../../src/tools/browser/launch";
import {
	acquireBrowser,
	type BrowserHandle,
	releaseBrowser,
	terminateReleasedHeadlessBrowser,
} from "../../src/tools/browser/registry";
import type { ReadyInfo } from "../../src/tools/browser/tab-protocol";
import {
	__setAcquireTabWorkerDepsForTest,
	clearTabsForTest,
	expireBrowserReleaseForOwner,
	getTab,
	releaseTab,
	runInTab,
	setTabForTest,
	type TabSession,
} from "../../src/tools/browser/tab-supervisor";

function fixture(refCount: number) {
	const close = vi.fn(async () => {});
	const child = {
		pid: 424242,
		exitCode: null as number | null,
		signalCode: null as NodeJS.Signals | null,
		once: vi.fn(),
		kill: vi.fn(() => true),
	};
	const browser = {
		key: "deadline-test",
		kind: { kind: "headless", headless: true },
		refCount,
		browser: {
			connected: true,
			close,
			version: vi.fn(async () => "Chrome/test"),
			process: () => child,
			wsEndpoint: () => "ws://browser",
			targets: () => [],
		},
	} as unknown as BrowserHandle;
	const worker = {
		send: () => {},
		onMessage: () => () => {},
		onError: () => () => {},
		onClose: () => () => {},
		terminate: vi.fn(async () => {}),
	};
	const tab: TabSession = {
		name: "owned",
		ownerId: "owner",
		browser,
		worker,
		targetId: "target",
		state: "alive",
		kindTag: "headless",
		pending: new Map(),
		lastUsedAt: 0,
		info: { targetId: "target", url: "", viewport: { width: 1, height: 1 } },
		recoveryOpts: { timeoutMs: 10, ownerId: "owner" },
	};
	return { browser, worker, tab, close, child };
}

const session = { getSessionId: () => "owner", cwd: "/", settings: { get: () => undefined } } as unknown as ToolSession;

afterEach(() => {
	vi.restoreAllMocks();
	clearTabsForTest();
	__resetDeadTabRecoveryForTest();
});

describe("browser owner deadline", () => {
	it("does not signal a process group after Chrome exited by signal", () => {
		const { browser } = fixture(0);
		const kill = vi.fn(() => true);
		vi.spyOn(browser.browser, "process").mockReturnValue({
			pid: 424242,
			exitCode: null,
			signalCode: "SIGTERM",
			kill,
		} as unknown as childProcess.ChildProcess);
		const signal = vi.spyOn(process, "kill").mockReturnValue(true);
		const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
		try {
			Object.defineProperty(process, "platform", { value: "linux", configurable: true });
			terminateReleasedHeadlessBrowser(browser);
			expect(signal).not.toHaveBeenCalled();
			expect(kill).not.toHaveBeenCalled();
		} finally {
			Object.defineProperty(process, "platform", platform);
		}
	});

	it("uses the launch-bound Windows process-tree handle without resolving any executable", async () => {
		const { browser } = fixture(0);
		vi.spyOn(launch, "launchHeadlessBrowser").mockResolvedValue({ browser: browser.browser });
		const killTree = vi.fn(() => 1);
		const lookup = vi
			.spyOn(nativeProcessBindings().Process, "fromPid")
			.mockReturnValue({ killTree } as unknown as Process);
		const spawn = vi.spyOn(childProcess, "spawnSync").mockImplementation(() => {
			throw new Error("Executable lookup must not run");
		});
		const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
		let acquired: BrowserHandle | undefined;
		try {
			Object.defineProperty(process, "platform", { value: "win32", configurable: true });
			acquired = await acquireBrowser(browser.kind, { cwd: "/" });
			terminateReleasedHeadlessBrowser(acquired);
			expect(lookup).toHaveBeenCalledWith(424242);
			expect(lookup).toHaveBeenCalledTimes(1);
			expect(killTree).toHaveBeenCalledWith(9);
			expect(spawn).not.toHaveBeenCalled();
		} finally {
			if (acquired) await releaseBrowser(acquired, { kill: false });
			Object.defineProperty(process, "platform", platform);
		}
	});

	it("does not reopen a recycled PID at the deadline", async () => {
		const { browser } = fixture(0);
		vi.spyOn(launch, "launchHeadlessBrowser").mockResolvedValue({ browser: browser.browser });
		const originalKill = vi.fn(() => 0);
		const replacementKill = vi.fn(() => 1);
		const lookup = vi.spyOn(nativeProcessBindings().Process, "fromPid").mockReturnValue({
			killTree: originalKill,
		} as unknown as Process);
		const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
		let acquired: BrowserHandle | undefined;
		try {
			Object.defineProperty(process, "platform", { value: "win32", configurable: true });
			acquired = await acquireBrowser(browser.kind, { cwd: "/" });
			// Chrome exits, but its ChildProcess exit notification has not arrived yet.
			// The OS has already assigned the same PID to an unrelated live process.
			lookup.mockReturnValue({ killTree: replacementKill } as unknown as Process);
			terminateReleasedHeadlessBrowser(acquired);
			expect(replacementKill).not.toHaveBeenCalled();
			expect(originalKill).toHaveBeenCalledWith(9);
			expect(lookup).toHaveBeenCalledTimes(1);
		} finally {
			if (acquired) await releaseBrowser(acquired, { kill: false });
			Object.defineProperty(process, "platform", platform);
		}
	});

	it("signals the launch child at the deadline when launch pinning failed and close stalls", async () => {
		const { browser, child, close } = fixture(0);
		vi.spyOn(launch, "launchHeadlessBrowser").mockResolvedValue({ browser: browser.browser });
		const lookup = vi.spyOn(nativeProcessBindings().Process, "fromPid").mockReturnValue(null);
		const replacementKill = vi.fn(() => 1);
		const closed = Promise.withResolvers<void>();
		close.mockImplementation(() => closed.promise);
		const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
		let acquired: BrowserHandle | undefined;
		let releasing: Promise<void> | undefined;
		try {
			Object.defineProperty(process, "platform", { value: "win32", configurable: true });
			acquired = await acquireBrowser(browser.kind, { cwd: "/" });
			lookup.mockReturnValue({ killTree: replacementKill } as unknown as Process);
			releasing = releaseBrowser(acquired, { kill: false });
			terminateReleasedHeadlessBrowser(acquired);
			expect(child.kill).toHaveBeenCalledWith("SIGKILL");
			expect(replacementKill).not.toHaveBeenCalled();
			expect(lookup).toHaveBeenCalledTimes(1);
		} finally {
			closed.resolve();
			if (releasing) await releasing;
			else if (acquired) await releaseBrowser(acquired, { kill: false });
			Object.defineProperty(process, "platform", platform);
		}
	});

	it("rejects a recycled PID captured after Chrome exited but before its exit event", async () => {
		const { browser } = fixture(0);
		vi.spyOn(launch, "launchHeadlessBrowser").mockResolvedValue({ browser: browser.browser });
		const replacementKill = vi.fn(() => 1);
		const lookup = vi.spyOn(nativeProcessBindings().Process, "fromPid").mockReturnValue({
			killTree: replacementKill,
		} as unknown as Process);
		const version = vi.spyOn(browser.browser, "version").mockImplementation(async () => {
			expect(lookup).toHaveBeenCalledTimes(1);
			throw new Error("Protocol error: connection closed");
		});
		const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
		let acquired: BrowserHandle | undefined;
		try {
			Object.defineProperty(process, "platform", { value: "win32", configurable: true });
			acquired = await acquireBrowser(browser.kind, { cwd: "/" });
			terminateReleasedHeadlessBrowser(acquired);
			expect(replacementKill).not.toHaveBeenCalled();
			expect(version).toHaveBeenCalledTimes(1);
			expect(lookup).toHaveBeenCalledTimes(1);
		} finally {
			if (acquired) await releaseBrowser(acquired, { kill: false });
			Object.defineProperty(process, "platform", platform);
		}
	});

	it("uses the launch-bound POSIX process reference instead of a recyclable PID or PGID", async () => {
		const { browser, child, close } = fixture(0);
		vi.spyOn(launch, "launchHeadlessBrowser").mockResolvedValue({ browser: browser.browser });
		const originalKillTree = vi.fn(() => 1);
		const replacementKillTree = vi.fn(() => 1);
		const lookup = vi
			.spyOn(nativeProcessBindings().Process, "fromPid")
			.mockReturnValue({ killTree: originalKillTree } as unknown as Process);
		const signal = vi.spyOn(process, "kill").mockReturnValue(true);
		const closed = Promise.withResolvers<void>();
		close.mockImplementation(() => closed.promise);
		const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
		let acquired: BrowserHandle | undefined;
		let releasing: Promise<void> | undefined;
		try {
			Object.defineProperty(process, "platform", { value: "linux", configurable: true });
			acquired = await acquireBrowser(browser.kind, { cwd: "/" });
			// Chrome has been reaped off the event loop but its exit fields are stale,
			// and the numeric PID now resolves to a replacement process.
			lookup.mockReturnValue({ killTree: replacementKillTree } as unknown as Process);
			releasing = releaseBrowser(acquired, { kill: false });
			terminateReleasedHeadlessBrowser(acquired);
			expect(signal).not.toHaveBeenCalled();
			expect(child.kill).not.toHaveBeenCalled();
			expect(originalKillTree).toHaveBeenCalledWith(9);
			expect(replacementKillTree).not.toHaveBeenCalled();
			expect(lookup).toHaveBeenCalledTimes(1);
		} finally {
			closed.resolve();
			if (releasing) await releasing;
			else if (acquired) await releaseBrowser(acquired, { kill: false });
			Object.defineProperty(process, "platform", platform);
		}
	});

	it("fails closed for POSIX deadline cleanup when launch identity is unavailable", async () => {
		const { browser, child, close } = fixture(0);
		vi.spyOn(launch, "launchHeadlessBrowser").mockResolvedValue({ browser: browser.browser });
		const lookup = vi.spyOn(nativeProcessBindings().Process, "fromPid").mockReturnValue(null);
		const signal = vi.spyOn(process, "kill").mockReturnValue(true);
		const closed = Promise.withResolvers<void>();
		close.mockImplementation(() => closed.promise);
		const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
		let acquired: BrowserHandle | undefined;
		let releasing: Promise<void> | undefined;
		try {
			Object.defineProperty(process, "platform", { value: "linux", configurable: true });
			acquired = await acquireBrowser(browser.kind, { cwd: "/" });
			releasing = releaseBrowser(acquired, { kill: false });
			terminateReleasedHeadlessBrowser(acquired);
			expect(signal).not.toHaveBeenCalled();
			expect(child.kill).not.toHaveBeenCalled();
			expect(lookup).toHaveBeenCalledTimes(1);
		} finally {
			closed.resolve();
			if (releasing) await releasing;
			else if (acquired) await releaseBrowser(acquired, { kill: false });
			Object.defineProperty(process, "platform", platform);
		}
	});

	it("expires a replaced tab while its claimed release awaits worker termination", async () => {
		const { browser, tab, worker, close } = fixture(1);
		const replacement = fixture(1);
		replacement.tab.ownerId = "foreign";
		const started = Promise.withResolvers<void>();
		const terminated = Promise.withResolvers<void>();
		const closed = Promise.withResolvers<void>();
		close.mockImplementation(() => closed.promise);
		worker.terminate.mockImplementation(async () => {
			started.resolve();
			await terminated.promise;
		});
		const signal = vi.spyOn(process, "kill").mockReturnValue(true);
		tab.state = "dead";
		setTabForTest(tab);
		const releasing = releaseTab(tab.name);
		await started.promise;
		setTabForTest(replacement.tab);
		try {
			expireBrowserReleaseForOwner("owner");
			expect(browser.refCount).toBe(0);
			expect(close).toHaveBeenCalledTimes(1);
			expect(signal).not.toHaveBeenCalled();
			expect(replacement.browser.refCount).toBe(1);
			expect(replacement.close).not.toHaveBeenCalled();
		} finally {
			terminated.resolve();
			closed.resolve();
			await releasing;
		}
		expect(browser.refCount).toBe(0);
		expect(close).toHaveBeenCalledTimes(1);
		expect(getTab(tab.name)).toBe(replacement.tab);
	});

	for (const shared of [false, true]) {
		it(`reclaims an in-flight recovery hold and rejects late installation (shared=${shared})`, async () => {
			const { browser, tab, worker, close } = fixture(shared ? 2 : 1);
			const signal = vi.spyOn(process, "kill").mockReturnValue(true);
			const started = Promise.withResolvers<void>();
			const initialized = Promise.withResolvers<ReadyInfo>();
			tab.state = "dead";
			setTabForTest(tab);
			if (shared) setTabForTest({ ...tab, name: "foreign", ownerId: "foreign", state: "alive" });
			registerDeadTabRecovery(tab.name, tab.ownerId, { tab, browser, opts: tab.recoveryOpts });
			__setAcquireTabWorkerDepsForTest(
				async () => worker,
				async () => {
					started.resolve();
					return await initialized.promise;
				},
			);
			const running = runInTab(tab.name, { code: "1", timeoutMs: 10, session }).catch(error => error);
			await started.promise;
			try {
				expect(getTab(tab.name)).toBeUndefined();
				// Recovery preserves its target while acquisition separately reserves the new worker.
				expect(browser.refCount).toBe(shared ? 3 : 2);
				expireBrowserReleaseForOwner("owner");
				expect(browser.refCount).toBe(shared ? 1 : 0);
				expect(signal).not.toHaveBeenCalled();
				if (shared) expect(close).not.toHaveBeenCalled();
			} finally {
				initialized.resolve(tab.info);
			}
			expect(String(await running)).toContain("owner disposal deadline exceeded");
			expect(getTab(tab.name)).toBeUndefined();
			expect(browser.refCount).toBe(shared ? 1 : 0);
			if (shared) expect(getTab("foreign")).toBeDefined();
		});
	}

	it("does not consume another owner's reference when a force kill finishes after expiry", async () => {
		const { browser, tab, worker, close } = fixture(3);
		const started = Promise.withResolvers<void>();
		const terminated = Promise.withResolvers<void>();
		worker.terminate.mockImplementation(async () => {
			started.resolve();
			await terminated.promise;
		});
		setTabForTest(tab);
		setTabForTest({ ...tab, name: "owned-two" });
		setTabForTest({ ...tab, name: "foreign", ownerId: "foreign" });
		const running = runInTab(tab.name, { code: "1", timeoutMs: 1, session }).catch(error => error);
		await started.promise;
		try {
			expireBrowserReleaseForOwner("owner");
			expect(browser.refCount).toBe(1);
		} finally {
			terminated.resolve();
		}
		expect(String(await running)).toContain("hung past grace");
		expect(browser.refCount).toBe(1);
		expect(close).not.toHaveBeenCalled();
		expect(getTab("foreign")).toBeDefined();
	});
});
