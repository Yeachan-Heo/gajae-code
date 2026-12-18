import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { randomUUID } from "node:crypto";
import * as os from "node:os";
import * as path from "node:path";
import { spawnDetachedChild } from "../src/utils/detached-spawn";
import { drainMicrotasks } from "./helpers/microtasks";

const originalPlatform = process.platform;

function setPlatform(platform: NodeJS.Platform): void {
	Object.defineProperty(process, "platform", { value: platform, configurable: true });
}

function stubBunSpawn(run: (command: string[], options: unknown) => unknown) {
	return spyOn(Bun, "spawn").mockImplementation(((command: string[], options: unknown) =>
		run(command, options)) as unknown as typeof Bun.spawn);
}

function fakeBunSubprocess(pid: number) {
	const deferred = Promise.withResolvers<number>();
	let exitCode: number | null = null;
	const signalCode: NodeJS.Signals | null = null;
	const proc = {
		pid,
		get exitCode() {
			return exitCode;
		},
		get signalCode() {
			return signalCode;
		},
		exited: deferred.promise.then(code => {
			exitCode = code;
			return code;
		}),
		kill: (_signal?: NodeJS.Signals | number) => undefined,
		unref: () => undefined,
	};
	return { proc, resolve: (code = 0) => deferred.resolve(code) };
}

afterEach(() => {
	setPlatform(originalPlatform);
	(Bun.spawn as unknown as { mockRestore?: () => void }).mockRestore?.();
});

describe("spawnDetachedChild", () => {
	it("emits spawn exactly once for a real child", async () => {
		const child = spawnDetachedChild(process.execPath, ["-e", "process.exit(3)"], {
			stdio: ["ignore", "ignore", "ignore"],
		});
		let spawnCount = 0;
		child.on("spawn", () => {
			spawnCount += 1;
		});
		const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
			child.once("error", reject);
			child.once("exit", (code, signal) => resolve({ code, signal }));
		});
		await expect(exit).resolves.toEqual({ code: 3, signal: null });
		await drainMicrotasks();
		expect(spawnCount).toBe(1);
		expect(child.exitCode).toBe(3);
	});

	it("surfaces spawn errors without emitting spawn", async () => {
		const missing = path.join(os.tmpdir(), `gjc-detached-missing-${randomUUID()}`);
		const child = spawnDetachedChild(missing, [], { stdio: ["ignore", "ignore", "ignore"] });
		let spawnCount = 0;
		child.on("spawn", () => {
			spawnCount += 1;
		});
		const error = await new Promise<Error>(resolve => child.once("error", resolve));
		await drainMicrotasks();
		expect((error as NodeJS.ErrnoException).code).toBe("ENOENT");
		expect(spawnCount).toBe(0);
	});

	it("spawns a hiddenConsole Windows host with windowsHide and without detached", async () => {
		setPlatform("win32");
		const fake = fakeBunSubprocess(5150);
		let receivedCommand: string[] | undefined;
		let receivedOptions: Record<string, unknown> | undefined;
		stubBunSpawn((command, options) => {
			receivedCommand = command;
			receivedOptions = options as Record<string, unknown>;
			return fake.proc;
		});
		const child = spawnDetachedChild("C:\\gjc\\gjc.exe", ["--flag"], {
			cwd: "C:\\work",
			env: { GJC_TEST: "1" },
			stdio: ["ignore", "ignore", "ignore"],
			hiddenConsole: true,
		});
		expect(receivedCommand).toEqual(["C:\\gjc\\gjc.exe", "--flag"]);
		expect(receivedOptions).toEqual({
			cwd: "C:\\work",
			env: { GJC_TEST: "1" },
			stdio: ["ignore", "ignore", "ignore"],
			windowsHide: true,
		});
		expect(receivedOptions).not.toHaveProperty("detached");

		let spawnCount = 0;
		child.on("spawn", () => {
			spawnCount += 1;
		});
		expect(child.pid).toBeUndefined();
		await drainMicrotasks();
		expect(spawnCount).toBe(1);
		expect(child.pid).toBe(5150);
		fake.resolve(0);
		await drainMicrotasks();
	});

	it("keeps detached true for Windows children that do not request a hidden console", async () => {
		setPlatform("win32");
		const fake = fakeBunSubprocess(5151);
		let receivedOptions: Record<string, unknown> | undefined;
		stubBunSpawn((_command, options) => {
			receivedOptions = options as Record<string, unknown>;
			return fake.proc;
		});
		const child = spawnDetachedChild("C:\\gjc\\gjc.exe", [], {});
		expect(receivedOptions).toMatchObject({ windowsHide: true, detached: true });
		await drainMicrotasks();
		expect(child.pid).toBe(5151);
		fake.resolve(0);
		await drainMicrotasks();
	});

	it("surfaces a synchronous Bun.spawn failure through the error event", async () => {
		setPlatform("win32");
		const failure = Object.assign(new Error("missing executable"), { code: "ENOENT" });
		stubBunSpawn(() => {
			throw failure;
		});
		const child = spawnDetachedChild("missing.exe", []);
		const errors: Error[] = [];
		let spawnCount = 0;
		child.on("spawn", () => {
			spawnCount += 1;
		});
		child.on("error", error => errors.push(error));
		const closed = new Promise<void>(resolve => child.once("close", () => resolve()));
		await closed;
		expect(errors).toEqual([failure]);
		expect(spawnCount).toBe(0);
		expect(child.pid).toBeUndefined();
	});
});
