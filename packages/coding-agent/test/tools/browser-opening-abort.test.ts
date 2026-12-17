import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Process, ProcessStatus } from "@gajae-code/natives";
import { untilAborted } from "@gajae-code/utils/abortable";
import * as native from "@gajae-code/utils/native-process";
import type { Browser } from "puppeteer-core";
import * as launch from "../../src/tools/browser/launch";
import {
	acquireBrowser,
	type BrowserHandle,
	expireBrowserOpeningsForOwner,
	releaseBrowser,
} from "../../src/tools/browser/registry";

function mockLaunchProcess() {
	const killTree = vi.fn(() => 1);
	const fromPid = vi.fn(() => ({ killTree }) as unknown as Process);
	vi.spyOn(native, "nativeProcessBindings").mockReturnValue({
		Process: { fromPid } as unknown as typeof Process,
		ProcessStatus: {} as typeof ProcessStatus,
	});
	return { killTree, fromPid };
}

afterEach(() => vi.restoreAllMocks());

describe("browser opening cancellation", () => {
	it("abandons a Windows opening stalled during verification when its last waiter aborts", async () => {
		const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
		const entered = Promise.withResolvers<void>();
		const version = Promise.withResolvers<string>();
		const close = vi.fn(async () => {});
		const kill = vi.fn(() => true);
		const child = { pid: 424242, exitCode: null, signalCode: null, once: vi.fn(), kill };
		const browser = {
			connected: true,
			process: () => child,
			version: () => {
				entered.resolve();
				return version.promise;
			},
			close,
		} as unknown as Browser;
		const replacementClose = vi.fn(async () => {});
		const replacement = {
			connected: true,
			process: () => ({ pid: 424243, exitCode: null, signalCode: null, once: vi.fn(), kill: vi.fn(() => true) }),
			version: async () => "Chrome/replacement",
			close: replacementClose,
		} as unknown as Browser;
		const launching = vi
			.spyOn(launch, "launchHeadlessBrowser")
			.mockResolvedValueOnce({ browser })
			.mockResolvedValueOnce({ browser: replacement });
		const { killTree, fromPid } = mockLaunchProcess();
		const kind = { kind: "headless", headless: true } as const;
		const controller = new AbortController();
		let retry: BrowserHandle | undefined;
		try {
			Object.defineProperty(process, "platform", { value: "win32", configurable: true });
			const opening = acquireBrowser(kind, { cwd: "/", ownerId: "owner", signal: controller.signal });
			const caller = untilAborted(controller.signal, opening).catch(error => error);
			await entered.promise;
			controller.abort();
			expect(await caller).toMatchObject({ name: "AbortError" });
			// Ordinary cancellation must reject the opening without an owner-deadline expiry.
			expect((await Promise.allSettled([opening]))[0].status).toBe("rejected");
			expect(close).toHaveBeenCalledTimes(1);
			expect(kill).toHaveBeenCalledWith("SIGKILL");
			expect(fromPid).toHaveBeenCalledTimes(1);
			expect(killTree).not.toHaveBeenCalled();
			// A same-key retry must launch immediately instead of joining the stalled verification.
			retry = await acquireBrowser(kind, { cwd: "/" });
			expect(launching).toHaveBeenCalledTimes(2);
			expect(fromPid).toHaveBeenCalledTimes(2);
			expect(killTree).not.toHaveBeenCalled();
		} finally {
			version.resolve("Chrome/test");
			if (retry) await releaseBrowser(retry, { kill: false });
			Object.defineProperty(process, "platform", platform);
		}
	});

	it("retains stalled Windows verification when another waiter remains active", async () => {
		const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
		const entered = Promise.withResolvers<void>();
		const version = Promise.withResolvers<string>();
		const close = vi.fn(async () => {});
		const kill = vi.fn(() => true);
		const child = { pid: 424242, exitCode: null, signalCode: null, once: vi.fn(), kill };
		const browser = {
			connected: true,
			process: () => child,
			version: () => {
				entered.resolve();
				return version.promise;
			},
			close,
		} as unknown as Browser;
		vi.spyOn(launch, "launchHeadlessBrowser").mockResolvedValue({ browser });
		const { killTree, fromPid } = mockLaunchProcess();
		const kind = { kind: "headless", headless: true } as const;
		const firstController = new AbortController();
		let handle: BrowserHandle | undefined;
		let first: Promise<BrowserHandle> | undefined;
		try {
			Object.defineProperty(process, "platform", { value: "win32", configurable: true });
			first = acquireBrowser(kind, { cwd: "/", ownerId: "owner", signal: firstController.signal });
			const firstCaller = untilAborted(firstController.signal, first).catch(error => error);
			await entered.promise;
			const second = acquireBrowser(kind, { cwd: "/", ownerId: "other" });
			firstController.abort();
			expect(await firstCaller).toMatchObject({ name: "AbortError" });
			// Another active waiter keeps the opening (and its stalled verification) alive.
			expect(kill).not.toHaveBeenCalled();
			expect(close).not.toHaveBeenCalled();
			expect(killTree).not.toHaveBeenCalled();
			version.resolve("Chrome/test");
			handle = await second;
			expect((await Promise.allSettled([first]))[0].status).toBe("rejected");
			expect(kill).not.toHaveBeenCalled();
			expect(close).not.toHaveBeenCalled();
			expect(fromPid).toHaveBeenCalledTimes(1);
			await releaseBrowser(handle, { kill: false });
			handle = undefined;
			expect(close).toHaveBeenCalledTimes(1);
			expect(kill).not.toHaveBeenCalled();
			expect(killTree).not.toHaveBeenCalled();
		} finally {
			version.resolve("Chrome/test");
			if (handle) await releaseBrowser(handle, { kill: false });
			Object.defineProperty(process, "platform", platform);
		}
	});

	it("abandons a Windows opening stalled during verification at the owner deadline", async () => {
		const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
		const entered = Promise.withResolvers<void>();
		const version = Promise.withResolvers<string>();
		const close = vi.fn(async () => {});
		const kill = vi.fn(() => true);
		const child = { pid: 424242, exitCode: null, signalCode: null, once: vi.fn(), kill };
		const browser = {
			connected: true,
			process: () => child,
			version: () => {
				entered.resolve();
				return version.promise;
			},
			close,
		} as unknown as Browser;
		vi.spyOn(launch, "launchHeadlessBrowser").mockResolvedValue({ browser });
		const { killTree, fromPid } = mockLaunchProcess();
		const kind = { kind: "headless", headless: true } as const;
		try {
			Object.defineProperty(process, "platform", { value: "win32", configurable: true });
			const opening = acquireBrowser(kind, { cwd: "/", ownerId: "owner" });
			await entered.promise;
			expireBrowserOpeningsForOwner("unrelated");
			expect(kill).not.toHaveBeenCalled();
			expect(close).not.toHaveBeenCalled();
			expireBrowserOpeningsForOwner("owner");
			expect((await Promise.allSettled([opening]))[0].status).toBe("rejected");
			expect(close).toHaveBeenCalledTimes(1);
			expect(kill).toHaveBeenCalledWith("SIGKILL");
			expect(fromPid).toHaveBeenCalledTimes(1);
			expect(killTree).not.toHaveBeenCalled();
		} finally {
			version.resolve("Chrome/test");
			Object.defineProperty(process, "platform", platform);
		}
	});
	for (const verificationFails of [false, true]) {
		for (const [abortedWaiters, activeWaiters] of [
			[1, 0],
			[2, 0],
			[1, 1],
		] as const) {
			it(`cleans ownerless Windows openings (aborted=${abortedWaiters}, active=${activeWaiters}, versionFailure=${verificationFails})`, async () => {
				const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
				const entered = Promise.withResolvers<void>();
				const version = Promise.withResolvers<string>();
				const close = vi.fn(async () => {});
				const browser = {
					connected: true,
					process: () => ({ pid: 424242, exitCode: null, signalCode: null, once: vi.fn() }),
					version: () => {
						entered.resolve();
						return version.promise;
					},
					close,
				} as unknown as Browser;
				const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-opening-abort-"));
				const launching = vi
					.spyOn(launch, "launchHeadlessBrowser")
					.mockResolvedValue({ browser, createdUserDataDir: dir });
				mockLaunchProcess();
				const controllers = Array.from({ length: abortedWaiters + activeWaiters }, () => new AbortController());
				const openings: Promise<BrowserHandle>[] = [];
				const callers: Promise<unknown>[] = [];
				let handles: BrowserHandle[] = [];
				try {
					Object.defineProperty(process, "platform", { value: "win32", configurable: true });
					for (const controller of controllers) {
						const opening = acquireBrowser(
							{ kind: "headless", headless: true },
							{ cwd: "/", signal: controller.signal },
						);
						openings.push(opening);
						callers.push(untilAborted(controller.signal, opening).catch(error => error));
						await entered.promise;
					}
					for (const controller of controllers.slice(0, abortedWaiters)) controller.abort();
					for (const caller of callers.slice(0, abortedWaiters)) {
						expect(await caller).toMatchObject({ name: "AbortError" });
					}
					if (verificationFails) version.reject(new Error("CDP closed"));
					else version.resolve("Chrome/test");
					const results = await Promise.allSettled(openings);
					handles = results.flatMap(result => (result.status === "fulfilled" ? [result.value] : []));
					expect(launching).toHaveBeenCalledTimes(1);
					if (activeWaiters === 0) {
						expect(close).toHaveBeenCalledTimes(1);
						expect(fs.existsSync(dir)).toBe(false);
						const replacement = await acquireBrowser({ kind: "headless", headless: true }, { cwd: "/" });
						handles.push(replacement);
						expect(launching).toHaveBeenCalledTimes(2);
					} else {
						expect(handles).toHaveLength(1);
						expect(close).not.toHaveBeenCalled();
						expect(fs.existsSync(dir)).toBe(true);
					}
					for (const result of results.slice(0, abortedWaiters)) expect(result.status).toBe("rejected");
				} finally {
					version.resolve("Chrome/test");
					for (const handle of new Set(handles)) await releaseBrowser(handle, { kill: false });
					Object.defineProperty(process, "platform", platform);
					fs.rmSync(dir, { recursive: true, force: true });
				}
			});
		}
	}
});
