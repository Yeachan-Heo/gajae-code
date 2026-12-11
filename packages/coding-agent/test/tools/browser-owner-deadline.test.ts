import { afterEach, describe, expect, it, vi } from "bun:test";
import * as childProcess from "node:child_process";
import type { Process } from "@gajae-code/natives";
import { nativeProcessBindings } from "@gajae-code/utils/native-process";
import type { ToolSession } from "../../src/sdk";
import { __resetDeadTabRecoveryForTest, registerDeadTabRecovery } from "../../src/tools/browser/dead-tab-recovery";
import { type BrowserHandle, terminateReleasedHeadlessBrowser } from "../../src/tools/browser/registry";
import type { ReadyInfo } from "../../src/tools/browser/tab-protocol";
import {
	__setAcquireTabWorkerDepsForTest,
	clearTabsForTest,
	expireBrowserReleaseForOwner,
	getTab,
	runInTab,
	setTabForTest,
	type TabSession,
} from "../../src/tools/browser/tab-supervisor";

function fixture(refCount: number) {
	const close = vi.fn(async () => {});
	const browser = {
		key: "deadline-test",
		kind: { kind: "headless", headless: true },
		refCount,
		browser: {
			connected: true,
			close,
			process: () => ({ pid: 424242, exitCode: null }),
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
	return { browser, worker, tab, close };
}

const session = { getSessionId: () => "owner", cwd: "/", settings: { get: () => undefined } } as unknown as ToolSession;

afterEach(() => {
	vi.restoreAllMocks();
	clearTabsForTest();
	__resetDeadTabRecoveryForTest();
});

describe("browser owner deadline", () => {
	it("uses native Windows process-tree termination without resolving any executable", () => {
		const { browser } = fixture(0);
		const killTree = vi.fn(() => 1);
		const lookup = vi
			.spyOn(nativeProcessBindings().Process, "fromPid")
			.mockReturnValue({ killTree } as unknown as Process);
		const spawn = vi.spyOn(childProcess, "spawnSync").mockImplementation(() => {
			throw new Error("Executable lookup must not run");
		});
		const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
		try {
			Object.defineProperty(process, "platform", { value: "win32", configurable: true });
			terminateReleasedHeadlessBrowser(browser);
			expect(lookup).toHaveBeenCalledWith(424242);
			expect(killTree).toHaveBeenCalledWith(9);
			expect(spawn).not.toHaveBeenCalled();
		} finally {
			Object.defineProperty(process, "platform", platform);
		}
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
				if (shared) {
					expect(close).not.toHaveBeenCalled();
					expect(signal).not.toHaveBeenCalled();
				} else if (process.platform !== "win32") expect(signal).toHaveBeenCalledWith(-424242, "SIGKILL");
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
