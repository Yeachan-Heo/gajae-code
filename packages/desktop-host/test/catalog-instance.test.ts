import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	acquireCatalogInstance,
	CATALOG_INSTANCE_BUSY_MESSAGE,
	CatalogInstanceBusyError,
} from "../src/catalog-instance";

const repoRoot = path.resolve(import.meta.dir, "../../..");
const hostEntry = path.join(repoRoot, "packages/desktop-host/src/index.ts");

const directories: string[] = [];
const children = new Set<Bun.Subprocess<"pipe", "pipe", "pipe">>();

async function temporaryDirectory(): Promise<string> {
	const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "desktop-catalog-instance-")));
	directories.push(directory);
	return directory;
}

afterEach(async () => {
	for (const child of children) {
		if (child.exitCode === null) {
			child.kill("SIGKILL");
			await child.exited;
		}
	}
	children.clear();
	for (const directory of directories.splice(0)) await fs.rm(directory, { recursive: true, force: true });
});

type DesktopFrameRecord = Record<string, unknown>;

function readJsonLines(stream: ReadableStream<Uint8Array>) {
	const decoder = new TextDecoder();
	const buffered: string[] = [];
	const pending: Array<{
		resolve: (line: string) => void;
		reject: (error: Error) => void;
	}> = [];
	const finished = Promise.withResolvers<void>();
	const push = (line: string) => {
		const waiter = pending.shift();
		if (waiter) waiter.resolve(line);
		else buffered.push(line);
	};
	void (async () => {
		let buffer = "";
		try {
			for await (const chunk of stream) {
				buffer += decoder.decode(chunk, { stream: true });
				for (let index = buffer.indexOf("\n"); index >= 0; index = buffer.indexOf("\n")) {
					const line = buffer.slice(0, index).trim();
					buffer = buffer.slice(index + 1);
					if (line) push(line);
				}
			}
			buffer += decoder.decode();
			if (buffer.trim()) push(buffer.trim());
		} catch (error) {
			const failure = error instanceof Error ? error : new Error(String(error));
			for (const waiter of pending.splice(0)) waiter.reject(failure);
		} finally {
			for (const waiter of pending.splice(0)) waiter.reject(new Error("Desktop host output ended"));
			finished.resolve();
		}
	})();
	const parse = (line: string): DesktopFrameRecord => {
		const value: unknown = JSON.parse(line);
		if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid desktop frame");
		return value as DesktopFrameRecord;
	};
	return {
		async next(timeoutMs = 20_000): Promise<DesktopFrameRecord> {
			if (buffered.length) return parse(buffered.shift()!);
			const result = Promise.withResolvers<string>();
			const waiter = { resolve: result.resolve, reject: result.reject };
			pending.push(waiter);
			const timer = setTimeout(() => {
				const index = pending.indexOf(waiter);
				if (index >= 0) pending.splice(index, 1);
				result.reject(new Error("Timed out waiting for a desktop frame"));
			}, timeoutMs);
			try {
				return parse(await result.promise);
			} finally {
				clearTimeout(timer);
			}
		},
		async remaining(): Promise<DesktopFrameRecord[]> {
			await finished.promise;
			return buffered.splice(0).map(parse);
		},
	};
}

function spawnHost(home: string, dataDir: string) {
	const child = Bun.spawn([process.execPath, hostEntry], {
		cwd: repoRoot,
		env: {
			HOME: home,
			PATH: process.env.PATH ?? "/usr/bin:/bin",
			GJC_DESKTOP_ISOLATED: "1",
			GJC_DESKTOP_DATA_DIR: dataDir,
		},
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
	});
	children.add(child);
	const frames = readJsonLines(child.stdout);
	const stderr = new Response(child.stderr).text();
	const send = async (request: Record<string, unknown>) => {
		child.stdin.write(`${JSON.stringify(request)}\n`);
		await child.stdin.flush();
	};
	const request = async (method: string, params: Record<string, unknown> = {}) => {
		const id = crypto.randomUUID();
		await send({ id, method, params });
		for (;;) {
			const frame = await frames.next();
			if (frame.type === "response" && frame.id === id) return frame;
			if (frame.type === "fatal") throw new Error(`Host fatal: ${String(frame.error)}`);
		}
	};
	const shutdown = async () => {
		expect(await request("shutdown")).toMatchObject({ type: "response", ok: true });
		child.stdin.end();
		expect(await child.exited).toBe(0);
		await frames.remaining();
	};
	return { child, frames, stderr, send, request, shutdown };
}

describe("desktop catalog instance guard", () => {
	test("holds one data directory while allowing separate data directories and re-acquisition", async () => {
		const root = await temporaryDirectory();
		const firstDir = path.join(root, "first");
		const secondDir = path.join(root, "second");
		const first = await acquireCatalogInstance(firstDir);
		try {
			const failure = await acquireCatalogInstance(firstDir).then(
				() => undefined,
				(error: unknown) => error,
			);
			expect(failure).toBeInstanceOf(CatalogInstanceBusyError);
			expect((failure as Error).message).toBe(CATALOG_INSTANCE_BUSY_MESSAGE);
			const second = await acquireCatalogInstance(secondDir);
			second.close();
		} finally {
			first.close();
		}
		const reopened = await acquireCatalogInstance(firstDir);
		reopened.close();
		for (const directory of [firstDir, secondDir]) {
			const entries = await fs.readdir(directory);
			expect(entries).toContain("catalog-instance.sqlite");
			expect(entries).not.toContain("catalog.json");
			expect(entries).not.toContain("deliveries.json");
		}
	});

	test("refuses a hardlinked lock file", async () => {
		const root = await temporaryDirectory();
		const dataDir = path.join(root, "data");
		await fs.mkdir(dataDir);
		const foreign = path.join(root, "foreign.sqlite");
		await Bun.write(foreign, "");
		await fs.link(foreign, path.join(dataDir, "catalog-instance.sqlite"));
		await expect(acquireCatalogInstance(dataDir)).rejects.toThrow("not a private regular file");
		expect(await Bun.file(foreign).text()).toBe("");
	});

	test("refuses a production host before initialization and emits only a safe fatal frame", async () => {
		const root = await temporaryDirectory();
		const home = path.join(root, "home");
		const dataDir = path.join(root, "data");
		const probe = await acquireCatalogInstance(dataDir);
		try {
			const host = spawnHost(home, dataDir);
			const fatal = await host.frames.next();
			expect(fatal).toEqual({ type: "fatal", error: CATALOG_INSTANCE_BUSY_MESSAGE });
			expect(String(fatal.error)).not.toContain(dataDir);
			expect(await host.child.exited).toBe(1);
			expect(await host.frames.remaining()).toEqual([]);
			expect(await host.stderr).not.toContain(dataDir);
			const entries = await fs.readdir(dataDir);
			expect(
				entries.filter(entry => entry !== "catalog-instance.sqlite" && entry !== "catalog-instance.sqlite-journal"),
			).toEqual([]);
		} finally {
			probe.close();
		}
	}, 30_000);

	test("rejects a second production host and recovers after the first shuts down", async () => {
		const root = await temporaryDirectory();
		const home = path.join(root, "home");
		const dataDir = path.join(root, "data");
		const first = spawnHost(home, dataDir);
		expect(await first.request("bootstrap")).toMatchObject({ type: "response", ok: true });
		const second = spawnHost(home, dataDir);
		expect(await second.frames.next()).toEqual({ type: "fatal", error: CATALOG_INSTANCE_BUSY_MESSAGE });
		expect(await second.child.exited).toBe(1);
		expect(await second.frames.remaining()).toEqual([]);
		const independent = spawnHost(home, path.join(root, "independent"));
		expect(await independent.request("bootstrap")).toMatchObject({ type: "response", ok: true });
		await independent.shutdown();
		await first.shutdown();
		const next = spawnHost(home, dataDir);
		expect(await next.request("bootstrap")).toMatchObject({ type: "response", ok: true });
		await next.shutdown();
	}, 60_000);

	test.skipIf(process.platform === "win32")(
		"uses the locked directory even if its alias changes before bootstrap",
		async () => {
			const root = await temporaryDirectory();
			const first = path.join(root, "original");
			const other = path.join(root, "other");
			const alias = path.join(root, "alias");
			await fs.mkdir(first);
			await fs.mkdir(other);
			await Bun.write(path.join(other, "catalog.json"), "invalid catalog");
			await fs.symlink(first, alias);
			const host = spawnHost(path.join(root, "home"), alias);
			const lockFile = path.join(first, "catalog-instance.sqlite");
			const deadline = performance.now() + 15_000;
			while (!(await fs.exists(lockFile)) && performance.now() < deadline && host.child.exitCode === null)
				await Bun.sleep(20);
			expect(await fs.readdir(first)).toContain("catalog-instance.sqlite");
			await fs.unlink(alias);
			await fs.symlink(other, alias);
			expect(await host.request("bootstrap")).toMatchObject({ type: "response", ok: true });
			await host.shutdown();
			expect(await fs.exists(path.join(first, "home"))).toBe(true);
			expect(await fs.exists(path.join(other, "home"))).toBe(false);
		},
		45_000,
	);

	test("recovers after a production host is SIGKILLed", async () => {
		const root = await temporaryDirectory();
		const home = path.join(root, "home");
		const dataDir = path.join(root, "data");
		const first = spawnHost(home, dataDir);
		expect(await first.request("bootstrap")).toMatchObject({ type: "response", ok: true });
		first.child.kill("SIGKILL");
		await first.child.exited;
		const next = spawnHost(home, dataDir);
		expect(await next.request("bootstrap")).toMatchObject({ type: "response", ok: true });
		await next.shutdown();
	}, 60_000);
});
