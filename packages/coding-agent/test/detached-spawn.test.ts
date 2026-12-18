import "@gajae-code/natives";
import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { spawnDetachedChild } from "../src/utils/detached-spawn";
import { drainMicrotasks } from "./helpers/microtasks";
import { trackTempDirs } from "./helpers/tracked-temp-dirs";

const originalPlatform = process.platform;
const trackedTemp = trackTempDirs();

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

	it("routes a hiddenConsole Windows host through the native spawn outside Bun.spawn", async () => {
		setPlatform("win32");
		const bunSpawn = stubBunSpawn(() => {
			throw new Error("hiddenConsole must not use Bun.spawn");
		});
		const child = spawnDetachedChild(process.execPath, ["-e", "process.exit(3)"], {
			stdio: ["ignore", "ignore", "ignore"],
			hiddenConsole: true,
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
		expect(bunSpawn).not.toHaveBeenCalled();
		expect(spawnCount).toBe(1);
		expect(child.pid).toBeGreaterThan(0);
		expect(child.exitCode).toBe(3);
		expect(child.signalCode).toBeNull();
	});

	it("forwards cwd, args, and environment to a hiddenConsole child", async () => {
		setPlatform("win32");
		const directory = await trackedTemp.mkdtemp(path.join(os.tmpdir(), "gjc-detached-spawn-"));
		const outputPath = path.join(directory, "probe.json");
		const scriptPath = path.join(directory, "probe.ts");
		await fs.writeFile(
			scriptPath,
			`import * as fs from "node:fs";
fs.writeFileSync(${JSON.stringify(outputPath)}, JSON.stringify({
	cwd: process.cwd(),
	arg: process.argv[2],
	env: process.env.GJC_HIDDEN_TEST ?? null,
}));
process.exit(7);
`,
		);
		const child = spawnDetachedChild(process.execPath, [scriptPath, "arg-value"], {
			cwd: directory,
			env: { ...process.env, GJC_HIDDEN_TEST: "hidden-value" },
			stdio: ["ignore", "ignore", "ignore"],
			hiddenConsole: true,
		});
		const exit = new Promise<number | null>((resolve, reject) => {
			child.once("error", reject);
			child.once("exit", code => resolve(code));
		});
		await expect(exit).resolves.toBe(7);
		const result = JSON.parse(await fs.readFile(outputPath, "utf8")) as {
			cwd: string;
			arg: string;
			env: string | null;
		};
		expect(await fs.realpath(result.cwd)).toBe(await fs.realpath(directory));
		expect(result.arg).toBe("arg-value");
		expect(result.env).toBe("hidden-value");
	});

	it("surfaces a hiddenConsole spawn failure without emitting spawn", async () => {
		setPlatform("win32");
		const missing = path.join(os.tmpdir(), `gjc-hidden-missing-${randomUUID()}`);
		const child = spawnDetachedChild(missing, [], {
			stdio: ["ignore", "ignore", "ignore"],
			hiddenConsole: true,
		});
		let spawnCount = 0;
		child.on("spawn", () => {
			spawnCount += 1;
		});
		const errors: Error[] = [];
		child.on("error", error => errors.push(error));
		const closed = new Promise<void>(resolve => child.once("close", () => resolve()));
		await closed;
		await drainMicrotasks();
		expect(errors).toHaveLength(1);
		expect(spawnCount).toBe(0);
		expect(child.pid).toBeUndefined();
	});

	it("rejects hiddenConsole on Windows when stdio is not ignored", async () => {
		setPlatform("win32");
		const bunSpawn = stubBunSpawn(() => {
			throw new Error("hiddenConsole must not use Bun.spawn");
		});
		const child = spawnDetachedChild(process.execPath, [], {
			stdio: ["ignore", "pipe", "ignore"],
			hiddenConsole: true,
		});
		let spawnCount = 0;
		child.on("spawn", () => {
			spawnCount += 1;
		});
		const errors: Error[] = [];
		child.on("error", error => errors.push(error));
		const closed = new Promise<void>(resolve => child.once("close", () => resolve()));
		await closed;
		await drainMicrotasks();
		expect(bunSpawn).not.toHaveBeenCalled();
		expect(errors).toHaveLength(1);
		expect(errors[0]?.message).toContain("ignored stdio");
		expect(spawnCount).toBe(0);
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
