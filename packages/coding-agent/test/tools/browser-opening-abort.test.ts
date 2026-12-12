import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Process } from "@gajae-code/natives";
import { untilAborted } from "@gajae-code/utils/abortable";
import { nativeProcessBindings } from "@gajae-code/utils/native-process";
import type { Browser } from "puppeteer-core";
import * as launch from "../../src/tools/browser/launch";
import { acquireBrowser, type BrowserHandle, releaseBrowser } from "../../src/tools/browser/registry";

afterEach(() => vi.restoreAllMocks());

describe("browser opening cancellation", () => {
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
				vi.spyOn(nativeProcessBindings().Process, "fromPid").mockReturnValue({
					killTree: vi.fn(() => 1),
				} as unknown as Process);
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
