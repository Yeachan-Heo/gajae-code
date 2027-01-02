import { afterEach, describe, expect, it, vi } from "bun:test";
import { createHash } from "node:crypto";
import * as fsSync from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { ArtifactManager, type ArtifactPublishOutcome } from "../src/session/artifacts";
import {
	ManagedSessionDescendantStore,
	ManagedSessionStorageTestHooks,
	managedDirectoryRoot,
} from "../src/session/internal/managed-session-storage";
import { SessionManager } from "../src/session/session-manager";
import { createManagedTaskPersistence } from "../src/task/executor";

interface RootCounter {
	visits: number;
	listings: number;
	asyncListings: number;
	syncListings: number;
	restore(): void;
}

const stores: ManagedSessionDescendantStore[] = [];
const directories: string[] = [];
const restores: Array<() => void> = [];

afterEach(async () => {
	for (const restore of restores.splice(0)) restore();
	vi.restoreAllMocks();
	for (const store of stores.splice(0)) store.close();
	await Promise.all(directories.splice(0).map(directory => fsp.rm(directory, { recursive: true, force: true })));
}, 120_000);

function installRootCounter(rootPath: string): RootCounter {
	const target = path.resolve(rootPath);
	const matches = (value: unknown) => {
		try {
			return path.resolve(String(value)) === target;
		} catch {
			return false;
		}
	};
	const counter: RootCounter = {
		visits: 0,
		listings: 0,
		asyncListings: 0,
		syncListings: 0,
		restore: () => {},
	};
	const originalAsync = fsp.opendir;
	const originalSync = fsSync.opendirSync;
	const asyncSpy = vi.spyOn(fsp, "opendir").mockImplementation(((...args: Parameters<typeof fsp.opendir>) => {
		const pending = originalAsync(...args);
		if (!matches(args[0])) return pending;
		return pending.then(directory => {
			counter.listings++;
			counter.asyncListings++;
			const wrapped = {
				async *[Symbol.asyncIterator]() {
					for await (const entry of directory) {
						counter.visits++;
						yield entry;
					}
				},
				close: () => directory.close(),
			};
			return wrapped as unknown as typeof directory;
		});
	}) as typeof fsp.opendir);
	const syncSpy = vi.spyOn(fsSync, "opendirSync").mockImplementation(((
		...args: Parameters<typeof fsSync.opendirSync>
	) => {
		const directory = originalSync(...args);
		if (!matches(args[0])) return directory;
		counter.listings++;
		counter.syncListings++;
		const wrapped = {
			readSync: () => {
				const entry = directory.readSync();
				if (entry) counter.visits++;
				return entry;
			},
			closeSync: () => directory.closeSync(),
		};
		return wrapped as unknown as typeof directory;
	}) as typeof fsSync.opendirSync);
	counter.restore = () => {
		asyncSpy.mockRestore();
		syncSpy.mockRestore();
	};
	restores.push(counter.restore);
	return counter;
}

async function openRoot(inertCount: number): Promise<{
	root: string;
	dir: string;
	store: ManagedSessionDescendantStore;
}> {
	const root = await fsp.mkdtemp(path.join(fsSync.realpathSync(os.tmpdir()), "gjc-artifact-lookup-"));
	directories.push(root);
	const dir = path.join(root, "artifacts");
	await fsp.mkdir(dir, { mode: 0o700 });
	const store = new ManagedSessionDescendantStore(managedDirectoryRoot(root), dir);
	stores.push(store);
	for (let start = 0; start < inertCount; start += 64) {
		const writes: Promise<void>[] = [];
		for (let index = start; index < Math.min(start + 64, inertCount); index++) {
			writes.push(fsp.writeFile(path.join(dir, `inert-${index}`), "x", { flag: "wx", mode: 0o600 }));
		}
		await Promise.all(writes);
	}
	return { root, dir, store };
}

async function consumeStream(stream: ReadableStream<Uint8Array>): Promise<string> {
	return await new Response(stream).text();
}

function writeMalformedPendingReceipt(root: string, dir: string, name: string): void {
	// Warm stores reconcile root receipts through pending-work markers; unmarked external files wait for a cold open.
	fsSync.writeFileSync(path.join(dir, name), "garbage", { flag: "wx", mode: 0o600 });
	const components = path
		.relative(root, dir)
		.split(path.sep)
		.filter(component => component.length > 0);
	const key = createHash("sha256")
		.update(`pending-work-v1\0${JSON.stringify(components)}`)
		.digest("hex");
	const keyDir = path.join(root, ".gjc-pending-work", key);
	fsSync.mkdirSync(keyDir, { recursive: true, mode: 0o700 });
	fsSync.writeFileSync(
		path.join(keyDir, ".marker-1-1.json"),
		JSON.stringify({ version: 1, parentComponents: components, pendingName: name }),
		{ flag: "wx", mode: 0o600 },
	);
}

function mutateNextAsyncListing(
	dir: string,
	mutation: () => void,
	placement: "first" | "end" = "first",
): { readonly mutated: boolean; restore(): void } {
	const target = path.resolve(dir);
	let intercepted = false;
	let mutated = false;
	const original = fsp.opendir;
	const spy = vi.spyOn(fsp, "opendir").mockImplementation(((...args: Parameters<typeof fsp.opendir>) => {
		const pending = original(...args);
		if (path.resolve(String(args[0])) !== target || intercepted) return pending;
		intercepted = true;
		return pending.then(directory => {
			const wrapped = {
				async *[Symbol.asyncIterator]() {
					let first = true;
					for await (const entry of directory) {
						yield entry;
						if (placement === "first" && first) {
							first = false;
							mutated = true;
							mutation();
						}
					}
					if (placement === "end") {
						mutated = true;
						mutation();
					}
				},
				close: () => directory.close(),
			};
			return wrapped as unknown as typeof directory;
		});
	}) as typeof fsp.opendir);
	return {
		get mutated() {
			return mutated;
		},
		restore: () => spy.mockRestore(),
	};
}

function mutateNextSyncListing(
	dir: string,
	mutation: () => void,
	placement: "first" | "end" = "first",
): { readonly mutated: boolean; restore(): void } {
	const target = path.resolve(dir);
	let intercepted = false;
	let mutated = false;
	const original = fsSync.opendirSync;
	const spy = vi.spyOn(fsSync, "opendirSync").mockImplementation(((...args: Parameters<typeof fsSync.opendirSync>) => {
		const directory = original(...args);
		if (path.resolve(String(args[0])) !== target || intercepted) return directory;
		if (!(new Error().stack ?? "").includes("refreshExistingIdsSync")) return directory;
		intercepted = true;
		let first = true;
		return {
			readSync: () => {
				const entry = directory.readSync();
				if (placement === "first" && first) {
					first = false;
					mutated = true;
					mutation();
				} else if (placement === "end" && !entry && !mutated) {
					mutated = true;
					mutation();
				}
				return entry;
			},
			closeSync: () => directory.closeSync(),
		} as unknown as typeof directory;
	}) as typeof fsSync.opendirSync);
	return {
		get mutated() {
			return mutated;
		},
		restore: () => spy.mockRestore(),
	};
}

function mutateRoot(dir: string, kind: "file" | "claim"): void {
	if (kind === "claim") {
		fsSync.writeFileSync(path.join(dir, ".artifact-id-700"), "", { flag: "wx", mode: 0o600 });
		fsSync.writeFileSync(path.join(dir, "700.read.log"), "new", { flag: "wx", mode: 0o600 });
	} else {
		fsSync.writeFileSync(path.join(dir, "foreign.lock"), "", { flag: "wx", mode: 0o600 });
	}
	const past = new Date(Date.now() - 1000);
	fsSync.utimesSync(dir, past, past);
}

function seedConflictClaims(dir: string, start = 0): void {
	for (let id = start; id < start + 16; id++) {
		fsSync.writeFileSync(path.join(dir, `.artifact-id-${id}`), "", { flag: "wx", mode: 0o600 });
	}
}

interface LookupWorkerEvent {
	event: string;
	op?: string;
	id?: string;
	text?: string;
	visits?: number;
	listings?: number;
	asyncListings?: number;
	syncListings?: number;
	value?: number;
	message?: string;
}

interface LookupWorkerHandle {
	readonly child: Bun.Subprocess;
	readonly output: Promise<[string, string]>;
	waitFor(predicate: (event: LookupWorkerEvent) => boolean, timeoutMs?: number): Promise<LookupWorkerEvent>;
	ready(): Promise<LookupWorkerEvent>;
	request(command: "save" | "read", payload?: { content?: string; id?: string }): Promise<LookupWorkerEvent>;
	close(): Promise<void>;
}

function spawnBusyWriter(root: string, dir: string) {
	const fixture = path.join(import.meta.dir, "fixtures/artifact-lookup-busy-writer.ts");
	const events: LookupWorkerEvent[] = [];
	let wake = Promise.withResolvers<void>();
	const child = Bun.spawn([process.execPath, "--no-env-file", fixture, dir], {
		cwd: dir,
		env: {
			PATH: process.env.PATH ?? "/usr/bin:/bin",
			HOME: path.join(root, "home"),
			TMPDIR: process.env.TMPDIR ?? os.tmpdir(),
			NO_COLOR: "1",
		},
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
		ipc(message) {
			events.push(message as LookupWorkerEvent);
			wake.resolve();
			wake = Promise.withResolvers<void>();
		},
	});
	const output = Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
	async function waitFor(
		predicate: (event: LookupWorkerEvent) => boolean,
		timeoutMs = 30_000,
	): Promise<LookupWorkerEvent> {
		const started = Date.now();
		for (;;) {
			const found = events.find(predicate);
			if (found) return found;
			const error = events.find(event => event.event === "error");
			if (error) throw new Error(`busy writer error: ${error.message}`);
			if (Date.now() - started > timeoutMs) {
				const [stdout, stderr] = await output;
				throw new Error(`busy writer timeout: ${stdout}\n${stderr}`);
			}
			await Promise.race([wake.promise, Bun.sleep(10)]);
		}
	}
	let sequence = 0;
	return {
		child,
		async ready() {
			return await waitFor(event => event.event === "ready");
		},
		async count() {
			const id = `count-${++sequence}`;
			child.send({ command: "count", id });
			const event = await waitFor(candidate => candidate.event === "count" && candidate.id === id);
			return event.value ?? 0;
		},
		async close() {
			child.send({ command: "close" });
			const closed = await waitFor(event => event.event === "closed");
			await child.exited;
			await output;
			return closed;
		},
	};
}

function spawnLookupWorker(root: string, dir: string): LookupWorkerHandle {
	const fixture = path.join(import.meta.dir, "fixtures/artifact-lookup-process-worker.ts");
	const events: LookupWorkerEvent[] = [];
	let wake = Promise.withResolvers<void>();
	const child = Bun.spawn([process.execPath, "--no-env-file", fixture, root, dir], {
		cwd: dir,
		env: {
			PATH: process.env.PATH ?? "/usr/bin:/bin",
			HOME: path.join(root, "home"),
			TMPDIR: process.env.TMPDIR ?? os.tmpdir(),
			NO_COLOR: "1",
		},
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
		ipc(message) {
			events.push(message as LookupWorkerEvent);
			wake.resolve();
			wake = Promise.withResolvers<void>();
		},
	});
	const output = Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
	async function waitFor(
		predicate: (event: LookupWorkerEvent) => boolean,
		timeoutMs = 30_000,
	): Promise<LookupWorkerEvent> {
		const started = Date.now();
		for (;;) {
			const found = events.find(predicate);
			if (found) return found;
			const error = events.find(event => event.event === "error");
			if (error) throw new Error(`lookup worker error: ${error.message}`);
			if (Date.now() - started > timeoutMs) {
				const [stdout, stderr] = await output;
				throw new Error(`lookup worker timeout: ${stdout}\n${stderr}`);
			}
			await Promise.race([wake.promise, Bun.sleep(10)]);
		}
	}
	let sequence = 0;
	return {
		child,
		output,
		waitFor,
		async ready() {
			return await waitFor(event => event.event === "ready");
		},
		async request(command: "save" | "read", payload: { content?: string; id?: string } = {}) {
			const op = `op-${++sequence}`;
			child.send({ command, op, ...payload });
			return await waitFor(event => event.event === "result" && event.op === op);
		},
		async close() {
			const op = `close-${++sequence}`;
			child.send({ command: "close", op });
			await waitFor(event => event.event === "closed" && event.op === op);
			await child.exited;
			await output;
		},
	};
}

describe("named-claim artifact lookup", () => {
	it("treats an overlong claim filename as absent and preserves legacy payload lookup", async () => {
		const { store, dir } = await openRoot(1);
		const prefix = "0".repeat(249);
		const id = `${prefix}5`;
		const missing = `${prefix}6`;
		expect(Buffer.byteLength(`${id}.log`)).toBeLessThanOrEqual(255);
		expect(Buffer.byteLength(`.artifact-id-${id}`)).toBeGreaterThan(255);
		fsSync.writeFileSync(path.join(dir, `${id}.log`), "legacy-long-id", { flag: "wx", mode: 0o600 });
		for (const target of [store, dir]) {
			const manager = new ArtifactManager(target);
			expect(await manager.exists(id)).toBe(true);
			expect(await manager.getPath(id)).toBe(path.join(dir, `${id}.log`));
			expect(await manager.readRange(id)).toBe("legacy-long-id");
			expect(await consumeStream(await manager.openReadStream(id))).toBe("legacy-long-id");
			expect(await manager.exists(missing)).toBe(false);
			expect(await manager.getPath(missing)).toBeNull();
			await expect(manager.readRange(missing)).rejects.toThrow(`artifact://${missing} not found`);
			await expect(manager.openReadStream(missing)).rejects.toThrow(`artifact://${missing} not found`);
		}
	});

	it("finds a foreign payload without a claim added while save waits for its claim or payload", async () => {
		for (const phase of ["claim", "payload"] as const) {
			const { store, dir } = await openRoot(1);
			fsSync.writeFileSync(path.join(dir, ".artifact-id-5"), "", { flag: "wx", mode: 0o600 });
			fsSync.writeFileSync(path.join(dir, "5.read.log"), "old", { flag: "wx", mode: 0o600 });
			const past = new Date(Date.now() - 5000);
			fsSync.utimesSync(dir, past, past);
			const manager = new ArtifactManager(store);
			expect(await manager.exists("999999")).toBe(false);

			const counter = installRootCounter(dir);
			counter.visits = 0;
			counter.listings = 0;
			counter.asyncListings = 0;
			counter.syncListings = 0;
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const originalPublish = store.publishNoReplace.bind(store);
			let intercepted = false;
			const publishSpy = vi
				.spyOn(store, "publishNoReplace")
				.mockImplementation(async (relativePath, bytes, onPublished) => {
					const matches =
						phase === "claim"
							? relativePath.startsWith(".artifact-id-")
							: !relativePath.startsWith(".artifact-id-") && relativePath.endsWith(".log");
					if (!intercepted && matches) {
						intercepted = true;
						entered.resolve();
						await release.promise;
					}
					return await originalPublish(relativePath, bytes, onPublished);
				});
			const saving = manager.save("own", "read");
			await entered.promise;
			fsSync.writeFileSync(path.join(dir, "700.read.log"), "foreign", { flag: "wx", mode: 0o600 });
			const pastForeign = new Date(Date.now() - 1000);
			fsSync.utimesSync(dir, pastForeign, pastForeign);
			release.resolve();
			const saved = await saving;
			expect(intercepted).toBe(true);
			publishSpy.mockRestore();
			expect(counter.asyncListings).toBe(0);

			expect(await manager.exists(saved)).toBe(true);
			expect(await manager.getPath(saved)).toBe(path.join(dir, `${saved}.read.log`));
			expect(await manager.readRange(saved)).toBe("own");
			expect(await manager.exists("5")).toBe(true);
			expect(await manager.getPath("5")).toBe(path.join(dir, "5.read.log"));
			expect(await manager.readRange("5")).toBe("old");
			expect(counter.asyncListings).toBe(0);

			expect(await manager.exists("999999")).toBe(false);
			expect(counter.asyncListings).toBe(1);
			expect(await manager.exists("999998")).toBe(false);
			expect(counter.asyncListings).toBe(1);

			expect(await manager.exists("700")).toBe(true);
			expect(await manager.getPath("700")).toBe(path.join(dir, "700.read.log"));
			expect(await manager.readRange("700")).toBe("foreign");
			counter.restore();
		}
	});

	for (const inertCount of [8, 50_001]) {
		it(`visits zero root entries for hits and steady-state misses on every read method (${inertCount} inert siblings)`, async () => {
			const { store, dir } = await openRoot(inertCount);
			const past = new Date(Date.now() - 5000);
			fsSync.utimesSync(dir, past, past);
			const manager = new ArtifactManager(store);
			const id = await manager.save("payload", "read");
			const counter = installRootCounter(dir);
			counter.visits = 0;
			counter.listings = 0;

			expect(await manager.exists(id)).toBe(true);
			expect(await manager.getPath(id)).toBe(path.join(dir, `${id}.read.log`));
			expect(await manager.readRange(id)).toBe("payload");
			expect(await consumeStream(await manager.openReadStream(id))).toBe("payload");
			expect(counter.visits).toBe(0);
			expect(counter.listings).toBe(0);

			expect(await manager.exists("999999")).toBe(false);
			expect(counter.listings).toBe(1);
			expect(counter.visits).toBe(inertCount + 2);
			const visitsAfterMiss = counter.visits;
			expect(await manager.getPath("999999")).toBeNull();
			await expect(manager.readRange("999999")).rejects.toThrow("not found");
			await expect(manager.openReadStream("999999")).rejects.toThrow("not found");
			expect(counter.visits).toBe(visitsAfterMiss);
			expect(counter.listings).toBe(1);

			const fresh = new ArtifactManager(store);
			expect(await fresh.readRange(id)).toBe("payload");
			expect(counter.visits).toBe(visitsAfterMiss);
			expect(counter.listings).toBe(1);

			counter.visits = 0;
			counter.listings = 0;
			const directory = await fsp.opendir(dir);
			let observed = 0;
			for await (const _entry of directory) observed++;
			expect(observed).toBe(inertCount + 2);
			expect(counter.visits).toBe(observed);
			expect(counter.listings).toBe(1);
		}, 120_000);
	}

	it("does six cross-reads through a second manager with zero entries after opening", async () => {
		const { store, dir } = await openRoot(8);
		const first = new ArtifactManager(store);
		const id = await first.save("cross", "read");
		const second = new ArtifactManager(store);
		const counter = installRootCounter(dir);

		expect(await second.exists("999999")).toBe(false);
		expect(counter.listings).toBe(1);
		expect(counter.visits).toBe(10);
		counter.visits = 0;
		counter.listings = 0;

		expect(await second.exists(id)).toBe(true);
		expect(await second.getPath(id)).toBe(path.join(dir, `${id}.read.log`));
		expect(await second.readRange(id)).toBe("cross");
		expect(await consumeStream(await second.openReadStream(id))).toBe("cross");
		expect(await second.exists("999999")).toBe(false);
		await expect(second.readRange("999999")).rejects.toThrow("not found");
		expect(counter.visits).toBe(0);
		expect(counter.listings).toBe(0);
	});

	it("shares one cold pass between a legacy lookup and the allocator on reopen", async () => {
		const { store, dir } = await openRoot(8);
		await store.publishNoReplace(".artifact-id-0", new Uint8Array());
		await store.publishNoReplace("0.read.log", Buffer.from("legacy"));
		const manager = new ArtifactManager(store);
		const counter = installRootCounter(dir);

		expect(await manager.getPath("0")).toBe(path.join(dir, "0.read.log"));
		expect(counter.listings).toBe(1);
		expect(counter.visits).toBe(10);
		counter.visits = 0;

		expect(await manager.exists("0")).toBe(true);
		expect(await manager.readRange("0")).toBe("legacy");
		expect(await consumeStream(await manager.openReadStream("0"))).toBe("legacy");
		expect(await manager.exists("999999")).toBe(false);
		expect(counter.visits).toBe(0);
		expect(counter.listings).toBe(1);

		expect(counter.asyncListings).toBe(1);
		const nextId = await manager.save("new", "read");
		expect(nextId).toBe("1");
		// The allocator reuses the cold-pass nextId state; only the managed
		// publication receipt scans (sync, unchanged by this lane) touch the root.
		expect(counter.asyncListings).toBe(1);
		const visitsAfterSave = counter.visits;
		expect(await manager.readRange(nextId)).toBe("new");
		expect(counter.visits).toBe(visitsAfterSave);
		expect(counter.asyncListings).toBe(1);
	});

	it("shares one cold pass between concurrent misses", async () => {
		const { store, dir } = await openRoot(8);
		const manager = new ArtifactManager(store);
		const counter = installRootCounter(dir);
		expect(await Promise.all([manager.exists("999999"), manager.exists("888888")])).toEqual([false, false]);
		expect(counter.asyncListings).toBe(1);
	});

	it("shares one refresh listing between concurrent misses after a foreign change", async () => {
		const { store, dir } = await openRoot(8);
		const manager = new ArtifactManager(store);
		expect(await manager.exists("999999")).toBe(false);
		fsSync.writeFileSync(path.join(dir, "foreign.lock"), "", { flag: "wx", mode: 0o600 });
		const past = new Date(Date.now() - 1000);
		fsSync.utimesSync(dir, past, past);
		const counter = installRootCounter(dir);
		expect(await Promise.all([manager.exists("111111"), manager.exists("222222")])).toEqual([false, false]);
		expect(counter.asyncListings).toBe(1);
		expect(await Promise.all([manager.exists("111111"), manager.exists("222222")])).toEqual([false, false]);
		expect(counter.asyncListings).toBe(1);
	});

	it("writes named claims atomically for save, allocatePath, publishExactText and staged commits", async () => {
		const { store, dir } = await openRoot(0);
		const manager = new ArtifactManager(store);
		expect(await manager.save("saved", "read")).toBe("0");
		expect(await fsp.readFile(path.join(dir, ".artifact-id-0"), "utf8")).toBe("0.read.log");

		const allocated = await manager.allocatePath("bash");
		expect(allocated.id).toBe("1");
		expect(await fsp.readFile(path.join(dir, ".artifact-id-1"), "utf8")).toBe("1.bash.log");
		manager.publishAllocatedSync("1", "bash", Buffer.from("allocated"));
		expect(await manager.readRange("1")).toBe("allocated");

		const exact = await manager.publishExactText("evicted text", { toolType: "evicted" });
		expect(exact.outcome).toBe("saved");
		if (exact.outcome !== "saved") throw new Error("expected saved outcome");
		expect(exact.handle.artifactId).toBe("2");
		expect(await fsp.readFile(path.join(dir, ".artifact-id-2"), "utf8")).toBe("2.evicted.log");
		expect(await manager.readRange("2")).toBe("evicted text");

		const staging = await manager.createAttemptStaging("attempt");
		const staged = await staging.save("staged", "read");
		const mapping = await manager.commitAttemptStaging(staging, "attempt");
		const mapped = mapping.get(staged);
		expect(mapped).toBe("3");
		expect(await fsp.readFile(path.join(dir, ".artifact-id-3"), "utf8")).toBe("3.read.log");
		expect(await manager.readRange("3")).toBe("staged");
	});

	it("finds an old-version artifact written after the cold pass", async () => {
		const { store } = await openRoot(8);
		const manager = new ArtifactManager(store);
		expect(await manager.exists("999999")).toBe(false);
		await store.publishNoReplace(".artifact-id-0", new Uint8Array());
		await store.publishNoReplace("0.read.log", Buffer.from("old-after"));
		expect(await manager.readRange("0")).toBe("old-after");
	});

	it("lists an empty claim without a payload on every lookup", async () => {
		const { store, dir } = await openRoot(8);
		await store.publishNoReplace(".artifact-id-0", new Uint8Array());
		await store.publishNoReplace(".artifact-id-1", new Uint8Array());
		const past = new Date(Date.now() - 1000);
		fsSync.utimesSync(dir, past, past);
		await Bun.sleep(30);
		const manager = new ArtifactManager(store);
		const counter = installRootCounter(dir);
		const reset = () => {
			counter.visits = 0;
			counter.listings = 0;
			counter.asyncListings = 0;
			counter.syncListings = 0;
		};

		expect(await manager.exists("0")).toBe(false);
		expect(counter.asyncListings).toBe(1);
		expect(counter.visits).toBe(10);
		reset();
		expect(await manager.exists("0")).toBe(false);
		expect(counter.asyncListings).toBe(1);
		expect(counter.visits).toBe(10);
		reset();
		expect(await manager.getPath("0")).toBeNull();
		expect(counter.asyncListings).toBe(1);
		reset();
		await expect(manager.readRange("0")).rejects.toThrow("not found");
		expect(counter.asyncListings).toBe(1);
		reset();
		await expect(manager.openReadStream("0")).rejects.toThrow("not found");
		expect(counter.asyncListings).toBe(1);

		fsSync.unlinkSync(path.join(dir, ".artifact-id-1"));
		reset();
		expect(await manager.exists("1")).toBe(false);
		expect(counter.asyncListings).toBe(1);

		const oldStat = fsSync.lstatSync(dir, { bigint: true });
		await store.publishNoReplace("0.read.log", Buffer.from("appeared"));
		const original = fsSync.lstatSync.bind(fsSync);
		const lstatSpy = vi.spyOn(fsSync, "lstatSync").mockImplementation(((
			...args: Parameters<typeof fsSync.lstatSync>
		) => {
			if (path.resolve(String(args[0])) === path.resolve(dir) && typeof args[1] === "object" && args[1]?.bigint)
				return oldStat;
			return original(...args);
		}) as typeof fsSync.lstatSync);
		try {
			reset();
			expect(await manager.readRange("0")).toBe("appeared");
			expect(counter.asyncListings).toBe(1);
		} finally {
			lstatSpy.mockRestore();
		}
	});

	it("removes one duplicate and returns the surviving payload", async () => {
		for (const targetKind of ["plain", "store"] as const) {
			const { store, dir } = await openRoot(0);
			fsSync.writeFileSync(path.join(dir, ".artifact-id-5"), "", { flag: "wx", mode: 0o600 });
			fsSync.writeFileSync(path.join(dir, "5.read.log"), "first", { flag: "wx", mode: 0o600 });
			fsSync.writeFileSync(path.join(dir, "5.txt"), "second", { flag: "wx", mode: 0o600 });
			const manager = new ArtifactManager(targetKind === "store" ? store : dir);
			await expect(manager.readRange("5")).rejects.toThrow("ambiguous id");
			expect(await manager.removeNamedBestEffort("5.txt")).toBe(true);
			const namedId = await manager.save("named", "read");
			const counter = installRootCounter(dir);
			expect(await manager.readRange("5")).toBe("first");
			expect(counter.asyncListings).toBe(1);
			expect(await manager.readRange(namedId)).toBe("named");
			expect(counter.asyncListings).toBe(1);
			expect(await manager.readRange("5")).toBe("first");
			expect(counter.asyncListings).toBe(1);
			counter.restore();
		}
	});

	it("keeps late duplicates of an unclaimed payload ambiguous by listing that lookup", async () => {
		const { store } = await openRoot(0);
		await store.publishNoReplace("7.txt", Buffer.from("legacy"));
		const manager = new ArtifactManager(store);
		expect(await manager.readRange("7")).toBe("legacy");
		await store.publishNoReplace("7.read.log", Buffer.from("second"));
		await expect(manager.readRange("7")).rejects.toThrow("ambiguous id");
		await expect(manager.getPath("7")).rejects.toThrow("ambiguous id");
	});

	it("keeps preexisting duplicate IDs ambiguous through the cold-pass map", async () => {
		const { store } = await openRoot(0);
		await store.publishNoReplace(".artifact-id-7", new Uint8Array());
		await store.publishNoReplace("7.txt", Buffer.from("first"));
		await store.publishNoReplace("7.read.log", Buffer.from("second"));
		const manager = new ArtifactManager(store);
		await expect(manager.readRange("7")).rejects.toThrow("ambiguous id");
	});

	it("does not let an own save hide an old writer payload for an orphan empty claim", async () => {
		const { store } = await openRoot(0);
		await store.publishNoReplace(".artifact-id-5", new Uint8Array());
		const manager = new ArtifactManager(store);
		expect(await manager.exists("5")).toBe(false);
		await store.publishNoReplace("5.read.log", Buffer.from("old-writer"));
		await manager.save("own", "read");
		expect(await manager.readRange("5")).toBe("old-writer");
	});

	it("serves an empty-claim legacy payload with zero entries after the shared cold pass", async () => {
		const { store, dir } = await openRoot(8);
		await store.publishNoReplace(".artifact-id-0", new Uint8Array());
		await store.publishNoReplace("0.read.log", Buffer.from("legacy"));
		const manager = new ArtifactManager(store);
		const counter = installRootCounter(dir);

		expect(await manager.exists("0")).toBe(true);
		expect(counter.listings).toBe(1);
		expect(counter.visits).toBe(10);
		counter.visits = 0;
		counter.listings = 0;

		expect(await manager.exists("0")).toBe(true);
		expect(await manager.getPath("0")).toBe(path.join(dir, "0.read.log"));
		expect(await manager.readRange("0")).toBe("legacy");
		expect(await consumeStream(await manager.openReadStream("0"))).toBe("legacy");
		expect(counter.visits).toBe(0);
		expect(counter.listings).toBe(0);
	});

	it("rejects an old writer claim conflict on a named ID and preserves the original file", async () => {
		const { store, dir } = await openRoot(0);
		const manager = new ArtifactManager(store);
		const id = await manager.save("original", "bash");
		await expect(store.publishNoReplace(`.artifact-id-${id}`, new Uint8Array())).rejects.toThrow(
			"destination_conflict",
		);
		// Old writers claim before publishing, so a conflicting claim stops them
		// from creating a second payload file under this ID.
		expect(await manager.readRange(id)).toBe("original");
		const files = (await fsp.readdir(dir)).filter(name => name.startsWith(`${id}.`));
		expect(files).toEqual([`${id}.bash.log`]);
		expect(await fsp.readFile(path.join(dir, `.artifact-id-${id}`), "utf8")).toBe(`${id}.bash.log`);
	});

	it("lists a payload after GC removes its claim and reports a removed payload as miss", async () => {
		const { store, dir } = await openRoot(8);
		const first = new ArtifactManager(store);
		const id = await first.save("gc-payload", "read");
		const second = new ArtifactManager(store);
		await second.exists("999999");
		fsSync.unlinkSync(path.join(dir, `.artifact-id-${id}`));
		const counter = installRootCounter(dir);
		expect(await second.readRange(id)).toBe("gc-payload");
		expect(counter.visits).toBeGreaterThan(0);

		fsSync.unlinkSync(path.join(dir, `${id}.read.log`));
		await expect(second.readRange(id)).rejects.toThrow("not found");
	});

	it("does not let a cached claimed file hide a reused ID after GC removes claim and payload", async () => {
		const { store, dir } = await openRoot(4);
		await store.publishNoReplace(".artifact-id-0", new Uint8Array());
		await store.publishNoReplace("0.read.log", Buffer.from("old"));
		const manager = new ArtifactManager(store);
		expect(await manager.readRange("0")).toBe("old");

		fsSync.unlinkSync(path.join(dir, ".artifact-id-0"));
		fsSync.unlinkSync(path.join(dir, "0.read.log"));
		await store.publishNoReplace(".artifact-id-0", new Uint8Array());
		await store.publishNoReplace("0.bash.log", Buffer.from("reused"));
		expect(await manager.readRange("0")).toBe("reused");
	});

	it("keeps a stale reused ID ambiguous when the old payload survives", async () => {
		const { store, dir } = await openRoot(4);
		await store.publishNoReplace(".artifact-id-0", new Uint8Array());
		await store.publishNoReplace("0.read.log", Buffer.from("old"));
		const manager = new ArtifactManager(store);
		expect(await manager.readRange("0")).toBe("old");

		fsSync.unlinkSync(path.join(dir, ".artifact-id-0"));
		await store.publishNoReplace(".artifact-id-0", new Uint8Array());
		await store.publishNoReplace("0.bash.log", Buffer.from("reused"));
		await expect(manager.readRange("0")).rejects.toThrow("ambiguous id");
	});

	it("resolves a named claim after GC reuse with a surviving orphan payload and zero listings", async () => {
		const { store, dir } = await openRoot(4);
		await store.publishNoReplace(".artifact-id-0", new Uint8Array());
		await store.publishNoReplace("0.read.log", Buffer.from("old"));
		const manager = new ArtifactManager(store);
		expect(await manager.readRange("0")).toBe("old");

		fsSync.unlinkSync(path.join(dir, ".artifact-id-0"));
		await store.publishNoReplace(".artifact-id-0", Buffer.from("0.bash.log"));
		await store.publishNoReplace("0.bash.log", Buffer.from("reused"));
		const counter = installRootCounter(dir);
		expect(await manager.readRange("0")).toBe("reused");
		const fresh = new ArtifactManager(store);
		expect(await fresh.readRange("0")).toBe("reused");
		expect(counter.visits).toBe(0);
		expect(counter.listings).toBe(0);
	});

	it("invalidates a cached plain map when directory content changes", async () => {
		const root = await fsp.mkdtemp(path.join(fsSync.realpathSync(os.tmpdir()), "gjc-plain-change-"));
		directories.push(root);
		const dir = path.join(root, "artifacts");
		await fsp.mkdir(dir, { mode: 0o700 });
		await fsp.writeFile(path.join(dir, ".artifact-id-5"), "", { flag: "wx", mode: 0o600 });
		await fsp.writeFile(path.join(dir, "5.read.log"), "old", { flag: "wx", mode: 0o600 });
		const manager = new ArtifactManager(dir);
		expect(await manager.readRange("5")).toBe("old");

		await fsp.writeFile(path.join(dir, "5.bash.log"), "second", { flag: "wx", mode: 0o600 });
		const past = new Date(Date.now() - 1000);
		fsSync.utimesSync(dir, past, past);
		await expect(manager.readRange("5")).rejects.toThrow("ambiguous id");
	});

	it("resolves a plain named claim after GC reuse with zero listings", async () => {
		const root = await fsp.mkdtemp(path.join(fsSync.realpathSync(os.tmpdir()), "gjc-plain-named-"));
		directories.push(root);
		const dir = path.join(root, "artifacts");
		await fsp.mkdir(dir, { mode: 0o700 });
		await fsp.writeFile(path.join(dir, ".artifact-id-0"), "", { flag: "wx", mode: 0o600 });
		await fsp.writeFile(path.join(dir, "0.read.log"), "old", { flag: "wx", mode: 0o600 });
		const manager = new ArtifactManager(dir);
		expect(await manager.readRange("0")).toBe("old");

		fsSync.unlinkSync(path.join(dir, ".artifact-id-0"));
		await fsp.writeFile(path.join(dir, ".artifact-id-0"), "0.bash.log", { flag: "wx", mode: 0o600 });
		await fsp.writeFile(path.join(dir, "0.bash.log"), "reused", { flag: "wx", mode: 0o600 });
		const past = new Date(Date.now() - 1000);
		fsSync.utimesSync(dir, past, past);
		const counter = installRootCounter(dir);
		expect(await manager.readRange("0")).toBe("reused");
		expect(await new ArtifactManager(dir).readRange("0")).toBe("reused");
		expect(counter.visits).toBe(0);
		expect(counter.listings).toBe(0);
	});

	it("does not list to discover a raw payload without a claim before an own save", async () => {
		const { store, dir } = await openRoot(4);
		const manager = new ArtifactManager(store);
		expect(await manager.save("zero", "read")).toBe("0");
		await store.publishNoReplace("1.old.log", Buffer.from("old"));
		const past = new Date(Date.now() - 1000);
		fsSync.utimesSync(dir, past, past);
		const counter = installRootCounter(dir);
		expect(await manager.save("next", "read")).toBe("1");
		expect(counter.asyncListings).toBe(0);
		counter.visits = 0;
		counter.listings = 0;
		expect(await manager.readRange("1")).toBe("next");
		expect(counter.listings).toBe(0);
	});

	it("resolves an own numeric named write after an empty cold map", async () => {
		const { store } = await openRoot(4);
		const manager = new ArtifactManager(store);
		expect(await manager.exists("999999")).toBe(false);
		await manager.publishNamedNoReplace("5.read.log", Buffer.from("own"));
		expect(await manager.readRange("5")).toBe("own");
	});

	it("reserves an own numeric named write before later allocations", async () => {
		const { store } = await openRoot(4);
		const manager = new ArtifactManager(store);
		expect(await manager.exists("999999")).toBe(false);
		await manager.publishNamedNoReplace("0.read.log", Buffer.from("own"));
		expect(await manager.save("next", "bash")).toBe("1");

		const second = await openRoot(4);
		const other = new ArtifactManager(second.store);
		expect(await other.exists("999999")).toBe(false);
		await other.publishNamedNoReplace("0.read.log", Buffer.from("own"));
		expect((await other.allocatePath("bash")).id).toBe("1");
		expect(other.allocateId()).toBe(2);
	});

	for (const kind of ["file", "claim"] as const) {
		it(`keeps first save, reads, sync allocation, and misses succeeding when a foreign ${kind} appears mid-listing`, async () => {
			const nextPayload = async (manager: ArtifactManager) => {
				if (kind === "claim") expect(await manager.readRange("700")).toBe("new");
			};

			{
				const { store, dir } = await openRoot(1);
				const manager = new ArtifactManager(store);
				const paused = mutateNextAsyncListing(dir, () => mutateRoot(dir, kind));
				const saved = await manager.save("first", "read");
				paused.restore();
				expect(paused.mutated).toBe(true);
				expect(await manager.readRange(saved)).toBe("first");
				await nextPayload(manager);
			}

			{
				const { store, dir } = await openRoot(1);
				const manager = new ArtifactManager(store);
				expect(await manager.exists("999999")).toBe(false);
				seedConflictClaims(dir);
				const paused = mutateNextAsyncListing(dir, () => mutateRoot(dir, kind));
				const saved = await manager.save("refreshed", "read");
				paused.restore();
				expect(paused.mutated).toBe(true);
				expect(await manager.readRange(saved)).toBe("refreshed");
				await nextPayload(manager);
			}

			{
				const { store, dir } = await openRoot(1);
				const manager = new ArtifactManager(store);
				expect(await manager.exists("999999")).toBe(false);
				seedConflictClaims(dir);
				const paused = mutateNextSyncListing(dir, () => mutateRoot(dir, kind));
				const id = manager.allocateId();
				paused.restore();
				expect(paused.mutated).toBe(true);
				manager.publishAllocatedSync(String(id), "read", Buffer.from("sync"));
				expect(await manager.readRange(String(id))).toBe("sync");
				await nextPayload(manager);
			}

			{
				const { store, dir } = await openRoot(1);
				const manager = new ArtifactManager(store);
				expect(await manager.exists("999999")).toBe(false);
				fsSync.writeFileSync(path.join(dir, ".artifact-id-5"), "", { flag: "wx", mode: 0o600 });
				fsSync.writeFileSync(path.join(dir, "5.read.log"), "old", { flag: "wx", mode: 0o600 });
				const past = new Date(Date.now() - 1000);
				fsSync.utimesSync(dir, past, past);
				const paused = mutateNextAsyncListing(dir, () => mutateRoot(dir, kind));
				expect(await manager.readRange("5")).toBe("old");
				paused.restore();
				expect(paused.mutated).toBe(true);
				await nextPayload(manager);
			}

			{
				const { store, dir } = await openRoot(1);
				const manager = new ArtifactManager(store);
				const paused = mutateNextAsyncListing(dir, () => mutateRoot(dir, kind));
				expect(await manager.exists("999999")).toBe(false);
				paused.restore();
				expect(paused.mutated).toBe(true);
				await nextPayload(manager);
			}
		});
	}

	it("refreshes the next lookup when a foreign raw payload appears during an internal refresh listing", async () => {
		const addRawPayload = (dir: string) => {
			fsSync.writeFileSync(path.join(dir, "700.read.log"), "raw", { flag: "wx", mode: 0o600 });
			const past = new Date(Date.now() - 1000);
			fsSync.utimesSync(dir, past, past);
		};

		const conflict = await openRoot(1);
		const conflictManager = new ArtifactManager(conflict.store);
		expect(await conflictManager.exists("999999")).toBe(false);
		seedConflictClaims(conflict.dir);
		const conflictPause = mutateNextAsyncListing(conflict.dir, () => addRawPayload(conflict.dir), "end");
		const saved = await conflictManager.save("refreshed", "read");
		conflictPause.restore();
		expect(conflictPause.mutated).toBe(true);
		expect(await conflictManager.readRange(saved)).toBe("refreshed");
		const conflictCounter = installRootCounter(conflict.dir);
		expect(await conflictManager.exists("111111")).toBe(false);
		expect(conflictCounter.asyncListings).toBe(1);
		conflictCounter.restore();
		expect(await conflictManager.readRange("700")).toBe("raw");

		const sync = await openRoot(1);
		const syncManager = new ArtifactManager(sync.store);
		expect(await syncManager.exists("999999")).toBe(false);
		seedConflictClaims(sync.dir);
		const syncPause = mutateNextSyncListing(sync.dir, () => addRawPayload(sync.dir), "end");
		const allocated = syncManager.allocateId();
		syncPause.restore();
		expect(syncPause.mutated).toBe(true);
		syncManager.publishAllocatedSync(String(allocated), "read", Buffer.from("sync"));
		const syncCounter = installRootCounter(sync.dir);
		expect(await syncManager.exists("111111")).toBe(false);
		expect(syncCounter.asyncListings).toBe(1);
		syncCounter.restore();
		expect(await syncManager.readRange("700")).toBe("raw");
		expect(await syncManager.readRange(String(allocated))).toBe("sync");
	});

	it("sees a foreign duplicate raw payload added during an internal refresh as ambiguous", async () => {
		const { store, dir } = await openRoot(1);
		fsSync.writeFileSync(path.join(dir, ".artifact-id-5"), "", { flag: "wx", mode: 0o600 });
		fsSync.writeFileSync(path.join(dir, "5.read.log"), "old", { flag: "wx", mode: 0o600 });
		const manager = new ArtifactManager(store);
		expect(await manager.readRange("5")).toBe("old");
		seedConflictClaims(dir, 6);
		const paused = mutateNextAsyncListing(
			dir,
			() => {
				fsSync.writeFileSync(path.join(dir, "5.bash.log"), "duplicate", { flag: "wx", mode: 0o600 });
				const past = new Date(Date.now() - 1000);
				fsSync.utimesSync(dir, past, past);
			},
			"end",
		);
		const saved = await manager.save("refreshed", "read");
		paused.restore();
		expect(paused.mutated).toBe(true);
		expect(await manager.readRange(saved)).toBe("refreshed");
		await expect(manager.readRange("5")).rejects.toThrow("ambiguous id");
	});

	it("refreshes before an own commit when beforePublish adds an external payload", async () => {
		const { store } = await openRoot(4);
		const manager = new ArtifactManager(store);
		expect(await manager.exists("999999")).toBe(false);
		const staged = await manager.createAttemptStaging("candidate");
		const stagedStore = staged.getManagedStore();
		if (stagedStore) stores.push(stagedStore);
		await staged.save("candidate", "bash");
		await manager.commitAttemptStaging(staged, "candidate", {
			beforePublish: async () => {
				await store.publishNoReplace("7.read.log", Buffer.from("external"));
			},
		});
		expect(await manager.readRange("7")).toBe("external");
	});

	it("lists once for the first miss after managed output generation cleanup and zero afterward", async () => {
		const { store, dir } = await openRoot(8);
		const past = new Date(Date.now() - 5000);
		fsSync.utimesSync(dir, past, past);
		const manager = new ArtifactManager(store);
		expect(await manager.exists("999999")).toBe(false);
		await manager.publishManagedOutputGeneration("selector.txt", "out", Buffer.from("one"), Buffer.from("meta-one"));
		await manager.publishManagedOutputGeneration("selector.txt", "out", Buffer.from("two"), Buffer.from("meta-two"));
		const counter = installRootCounter(dir);
		expect(await manager.exists("999999")).toBe(false);
		expect(counter.listings).toBe(1);
		const visitsAfterMiss = counter.visits;
		expect(await manager.exists("999998")).toBe(false);
		expect(counter.visits).toBe(visitsAfterMiss);
		expect(counter.listings).toBe(1);
	});

	it("does not reuse an absent-claim miss after the root changes", async () => {
		const { store, dir } = await openRoot(4);
		const manager = new ArtifactManager(store);
		expect(await manager.exists("999999")).toBe(false);
		await store.publishNoReplace("0.read.log", Buffer.from("raw"));
		const past = new Date(Date.now() - 1000);
		fsSync.utimesSync(dir, past, past);
		expect(await manager.readRange("0")).toBe("raw");
	});

	it("drops a plain cold scan when the directory is replaced during listing", async () => {
		const root = await fsp.mkdtemp(path.join(fsSync.realpathSync(os.tmpdir()), "gjc-plain-scan-"));
		directories.push(root);
		const dir = path.join(root, "artifacts");
		await fsp.mkdir(dir, { mode: 0o700 });
		await fsp.writeFile(path.join(dir, ".artifact-id-5"), "", { flag: "wx", mode: 0o600 });
		await fsp.writeFile(path.join(dir, "5.old.log"), "old", { flag: "wx", mode: 0o600 });
		const manager = new ArtifactManager(dir);
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let intercepted = false;
		const original = fsp.opendir;
		const spy = vi.spyOn(fsp, "opendir").mockImplementation(((...args: Parameters<typeof fsp.opendir>) => {
			const pending = original(...args);
			if (path.resolve(String(args[0])) !== path.resolve(dir) || intercepted) return pending;
			intercepted = true;
			return pending.then(directory => {
				const wrapper = {
					async *[Symbol.asyncIterator]() {
						let first = true;
						for await (const entry of directory) {
							yield entry;
							if (first) {
								first = false;
								entered.resolve();
								await release.promise;
							}
						}
					},
					close: () => directory.close(),
				};
				return wrapper as unknown as typeof directory;
			});
		}) as typeof fsp.opendir);
		restores.push(() => spy.mockRestore());

		const first = manager.readRange("5").then(
			() => null,
			error => error,
		);
		await entered.promise;
		fsSync.renameSync(dir, path.join(root, "old-artifacts"));
		await fsp.mkdir(dir, { mode: 0o700 });
		await fsp.writeFile(path.join(dir, ".artifact-id-5"), "", { flag: "wx", mode: 0o600 });
		await fsp.writeFile(path.join(dir, "5.new.log"), "new", { flag: "wx", mode: 0o600 });
		release.resolve();
		const firstFailure = await first;
		expect(firstFailure).toBeInstanceOf(Error);
		expect(await manager.readRange("5")).toBe("new");
	});

	it("rejects a deleted managed artifact root instead of reporting not found", async () => {
		const { store, dir } = await openRoot(0);
		const manager = new ArtifactManager(store);
		const id = await manager.save("value", "read");
		const moved = `${dir}.moved`;
		fsSync.renameSync(dir, moved);
		try {
			const failure = await manager.readRange(id).then(
				() => null,
				error => error,
			);
			expect(failure).toBeInstanceOf(Error);
			expect((failure as Error).message).not.toBe(`artifact://${id} not found`);
		} finally {
			fsSync.renameSync(moved, dir);
		}
	});

	it("drops a cached plain-root map when the artifact directory is replaced", async () => {
		const root = await fsp.mkdtemp(path.join(fsSync.realpathSync(os.tmpdir()), "gjc-plain-replace-"));
		directories.push(root);
		const dir = path.join(root, "artifacts");
		await fsp.mkdir(dir, { mode: 0o700 });
		await fsp.writeFile(path.join(dir, ".artifact-id-5"), "", { flag: "wx", mode: 0o600 });
		await fsp.writeFile(path.join(dir, "5.old.log"), "old", { flag: "wx", mode: 0o600 });
		const manager = new ArtifactManager(dir);

		expect(await manager.readRange("5")).toBe("old");
		fsSync.renameSync(dir, path.join(root, "old-artifacts"));
		await fsp.mkdir(dir, { mode: 0o700 });
		await fsp.writeFile(path.join(dir, ".artifact-id-5"), "", { flag: "wx", mode: 0o600 });
		await fsp.writeFile(path.join(dir, "5.new.log"), "new", { flag: "wx", mode: 0o600 });
		expect(await manager.readRange("5")).toBe("new");
	});

	it("keeps alternating saves and named reads at zero lookup listings", async () => {
		for (const inertCount of [8, 50_001]) {
			const { store, dir } = await openRoot(inertCount);
			const a = new ArtifactManager(store);
			const b = new ArtifactManager(store);
			await a.save("warm-a", "read");
			await b.save("warm-b", "read");
			const counter = installRootCounter(dir);
			const reset = () => {
				counter.visits = 0;
				counter.listings = 0;
				counter.asyncListings = 0;
				counter.syncListings = 0;
			};
			for (let index = 0; index < 3; index++) {
				reset();
				const aid = await a.save(`a-${index}`, "read");
				expect(counter.asyncListings).toBe(0);
				const visitsBeforeRead = counter.visits;
				expect(await b.readRange(aid)).toBe(`a-${index}`);
				expect(counter.visits).toBe(visitsBeforeRead);
				expect(counter.asyncListings).toBe(0);

				reset();
				const bid = await b.save(`b-${index}`, "read");
				expect(counter.asyncListings).toBe(0);
				const visitsBeforeNamedRead = counter.visits;
				expect(await a.readRange(bid)).toBe(`b-${index}`);
				expect(counter.visits).toBe(visitsBeforeNamedRead);
				expect(counter.asyncListings).toBe(0);
			}
			counter.restore();
		}
	}, 120_000);

	it("lists a miss and an empty claim at most once per foreign root change", async () => {
		const { store, dir } = await openRoot(4);
		const manager = new ArtifactManager(store);
		expect(await manager.exists("999999")).toBe(false);
		const counter = installRootCounter(dir);
		const reset = () => {
			counter.visits = 0;
			counter.listings = 0;
			counter.asyncListings = 0;
			counter.syncListings = 0;
		};
		reset();
		fsSync.writeFileSync(path.join(dir, "foreign.lock"), "", { mode: 0o600 });
		const past = new Date(Date.now() - 1000);
		fsSync.utimesSync(dir, past, past);
		expect(await manager.exists("999999")).toBe(false);
		expect(counter.asyncListings).toBe(1);
		expect(await manager.exists("999999")).toBe(false);
		expect(counter.asyncListings).toBe(1);

		await store.publishNoReplace(".artifact-id-0", new Uint8Array());
		await store.publishNoReplace("0.read.log", Buffer.from("legacy"));
		fsSync.utimesSync(dir, past, past);
		reset();
		expect(await manager.exists("0")).toBe(true);
		expect(counter.asyncListings).toBe(1);
		expect(await manager.exists("0")).toBe(true);
		expect(counter.asyncListings).toBe(1);
	});

	it.skipIf(process.platform === "win32")(
		"keeps two real processes alternating saves and named reads at zero lookup listings",
		async () => {
			for (const inertCount of [8, 50_001]) {
				const { root, dir } = await openRoot(inertCount);
				const a = spawnLookupWorker(root, dir);
				const b = spawnLookupWorker(root, dir);
				try {
					await Promise.all([a.ready(), b.ready()]);
					for (let index = 0; index < 3; index++) {
						const contentA = `process-a-${index}`;
						const savedA = await a.request("save", { content: contentA });
						expect(savedA.id).toBeDefined();
						expect(savedA.asyncListings).toBe(0);
						const readA = await b.request("read", { id: savedA.id });
						expect(readA.text).toBe(contentA);
						expect(readA.listings).toBe(0);
						expect(readA.visits).toBe(0);

						const contentB = `process-b-${index}`;
						const savedB = await b.request("save", { content: contentB });
						expect(savedB.id).toBeDefined();
						expect(savedB.asyncListings).toBe(0);
						const readB = await a.request("read", { id: savedB.id });
						expect(readB.text).toBe(contentB);
						expect(readB.listings).toBe(0);
						expect(readB.visits).toBe(0);
					}
					await Promise.all([a.close(), b.close()]);
				} catch (error) {
					a.child.kill();
					b.child.kill();
					throw error;
				}
			}
		},
		120_000,
	);

	it.skipIf(process.platform === "win32")(
		"keeps first saves and reads succeeding while another process adds files on a large root",
		async () => {
			const { root, dir } = await openRoot(50_001);
			const writer = spawnBusyWriter(root, dir);
			let worker: LookupWorkerHandle | undefined;
			try {
				await writer.ready();
				const before = await writer.count();
				worker = spawnLookupWorker(root, dir);
				const ready = await worker.ready();
				const during = await writer.count();
				expect(during).toBeGreaterThan(before);

				const saved = await worker.request("save", { content: "during-busy" });
				expect(saved.id).toBeDefined();
				const read = await worker.request("read", { id: saved.id });
				expect(read.text).toBe("during-busy");
				const imported = await worker.request("read", { id: ready.id });
				expect(imported.text).toBe("warm");

				await worker.close();
				worker = undefined;
				const closed = await writer.close();
				expect(closed.value).toBeGreaterThan(during);
			} catch (error) {
				worker?.child.kill();
				writer.child.kill();
				throw error;
			}
		},
		120_000,
	);

	it("keeps parent saves and named reads at zero lookup listings while a subagent writes", async () => {
		for (const inertCount of [8, 50_001]) {
			const root = await fsp.mkdtemp(path.join(fsSync.realpathSync(os.tmpdir()), "gjc-lookup-subagent-"));
			directories.push(root);
			const cwd = path.join(root, "workspace");
			await fsp.mkdir(cwd, { recursive: true });
			const parent = SessionManager.create(cwd, SessionManager.managedDestination(cwd, root));
			let child: SessionManager | undefined;
			try {
				await parent.ensureOnDisk();
				const artifacts = parent.getArtifactManager();
				if (!artifacts) throw new Error("expected managed artifact manager");
				const dir = artifacts.dir;
				await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
				for (let start = 0; start < inertCount; start += 64) {
					const writes: Promise<void>[] = [];
					for (let index = start; index < Math.min(start + 64, inertCount); index++) {
						writes.push(fsp.writeFile(path.join(dir, `inert-${index}`), "x", { flag: "wx", mode: 0o600 }));
					}
					await Promise.all(writes);
				}
				await artifacts.save("seed", "read");
				const persistence = createManagedTaskPersistence(artifacts, "0-child");
				child = await persistence.openSession(cwd);
				child.adoptArtifactManager(artifacts);
				child.appendMessage({ role: "user", content: "warm", timestamp: 1 });
				await child.flush();

				const counter = installRootCounter(dir);
				const reset = () => {
					counter.visits = 0;
					counter.listings = 0;
					counter.asyncListings = 0;
					counter.syncListings = 0;
				};
				reset();
				child.appendMessage({ role: "user", content: "running", timestamp: 2 });
				await child.flush();
				expect(counter.asyncListings).toBe(0);

				reset();
				await persistence.publishOutput("child output", Buffer.from("meta", "utf8"));
				expect(counter.asyncListings).toBe(0);

				reset();
				const id = await artifacts.save("parent after child", "read");
				expect(counter.asyncListings).toBe(0);

				reset();
				expect(await artifacts.readRange(id)).toBe("parent after child");
				expect(counter.listings).toBe(0);
				expect(counter.visits).toBe(0);
				counter.restore();
			} finally {
				await child?.close();
				await parent.close();
			}
		}
	}, 120_000);

	it("matches dev lookup results beside out-of-range numeric names", async () => {
		const outOfRange = "9007199254740992";
		for (const variant of ["payload", "claim", "both"] as const) {
			for (const targetKind of ["plain", "store"] as const) {
				const { store, dir } = await openRoot(0);
				fsSync.writeFileSync(path.join(dir, ".artifact-id-5"), "", { flag: "wx", mode: 0o600 });
				fsSync.writeFileSync(path.join(dir, "5.read.log"), "five", { flag: "wx", mode: 0o600 });
				if (variant !== "claim")
					fsSync.writeFileSync(path.join(dir, `${outOfRange}.log`), "big", { flag: "wx", mode: 0o600 });
				if (variant !== "payload")
					fsSync.writeFileSync(path.join(dir, `.artifact-id-${outOfRange}`), "", {
						flag: "wx",
						mode: 0o600,
					});
				const manager = new ArtifactManager(targetKind === "store" ? store : dir);
				expect(await manager.exists("5")).toBe(true);
				expect(await manager.getPath("5")).toBe(path.join(dir, "5.read.log"));
				expect(await manager.readRange("5")).toBe("five");
				expect(await consumeStream(await manager.openReadStream("5"))).toBe("five");
				if (variant === "claim") {
					expect(await manager.exists(outOfRange)).toBe(false);
					expect(await manager.getPath(outOfRange)).toBeNull();
					await expect(manager.readRange(outOfRange)).rejects.toThrow("not found");
					await expect(manager.openReadStream(outOfRange)).rejects.toThrow("not found");
				} else {
					expect(await manager.exists(outOfRange)).toBe(true);
					expect(await manager.getPath(outOfRange)).toBe(path.join(dir, `${outOfRange}.log`));
					expect(await manager.readRange(outOfRange)).toBe("big");
					expect(await consumeStream(await manager.openReadStream(outOfRange))).toBe("big");
				}
				expect(await manager.exists("7")).toBe(false);
				expect(await manager.getPath("7")).toBeNull();
				await expect(manager.readRange("7")).rejects.toThrow("not found");
				await expect(manager.openReadStream("7")).rejects.toThrow("not found");
			}
		}
	});

	it("keeps save, allocatePath and allocateId fail-closed on out-of-range descendants", async () => {
		const outOfRange = "9007199254740992";
		const seed = async () => {
			const { store, dir } = await openRoot(0);
			fsSync.writeFileSync(path.join(dir, ".artifact-id-5"), "", { flag: "wx", mode: 0o600 });
			fsSync.writeFileSync(path.join(dir, "5.read.log"), "five", { flag: "wx", mode: 0o600 });
			fsSync.writeFileSync(path.join(dir, `${outOfRange}.log`), "big", { flag: "wx", mode: 0o600 });
			return { store, dir };
		};
		for (const targetKind of ["plain", "store"] as const) {
			const make = (store: ManagedSessionDescendantStore, dir: string) =>
				new ArtifactManager(targetKind === "store" ? store : dir);

			{
				const { store, dir } = await seed();
				const manager = make(store, dir);
				expect(await manager.exists("5")).toBe(true);
				await expect(manager.save("x", "read")).rejects.toThrow("artifact_id_out_of_range");
				await expect(manager.allocatePath("read")).rejects.toThrow("artifact_id_out_of_range");
				expect(() => manager.allocateId()).toThrow("artifact_id_out_of_range");
			}

			{
				const { store, dir } = await seed();
				const saveManager = make(store, dir);
				await expect(saveManager.save("x", "read")).rejects.toThrow("artifact_id_out_of_range");
				expect(() => saveManager.allocateId()).toThrow("artifact_id_out_of_range");
				const pathManager = make(store, dir);
				await expect(pathManager.allocatePath("read")).rejects.toThrow("artifact_id_out_of_range");
				expect(() => pathManager.allocateId()).toThrow("artifact_id_out_of_range");
			}
		}
	});

	it("gives a concurrent lookup its result and an allocator its range error from one shared scan", async () => {
		const outOfRange = "9007199254740992";
		for (const targetKind of ["plain", "store"] as const) {
			for (const allocator of ["save", "allocatePath"] as const) {
				for (const order of ["lookup-first", "allocator-first"] as const) {
					const { store, dir } = await openRoot(0);
					fsSync.writeFileSync(path.join(dir, ".artifact-id-5"), "", { flag: "wx", mode: 0o600 });
					fsSync.writeFileSync(path.join(dir, "5.read.log"), "five", { flag: "wx", mode: 0o600 });
					fsSync.writeFileSync(path.join(dir, `${outOfRange}.log`), "big", {
						flag: "wx",
						mode: 0o600,
					});
					const past = new Date(Date.now() - 1000);
					fsSync.utimesSync(dir, past, past);
					const manager = new ArtifactManager(targetKind === "store" ? store : dir);
					const counter = installRootCounter(dir);
					const startAllocator = () =>
						allocator === "save" ? manager.save("x", "read") : manager.allocatePath("read");
					let lookup: Promise<boolean>;
					let allocation: Promise<unknown>;
					if (order === "lookup-first") {
						lookup = manager.exists("5");
						allocation = startAllocator();
					} else {
						allocation = startAllocator();
						lookup = manager.exists("5");
					}
					const [lookupResult, allocationResult] = await Promise.allSettled([lookup, allocation]);
					expect(lookupResult).toEqual({ status: "fulfilled", value: true });
					expect(allocationResult.status).toBe("rejected");
					if (allocationResult.status === "rejected")
						expect(String(allocationResult.reason)).toContain("artifact_id_out_of_range");
					expect(counter.asyncListings).toBe(1);
					const listingsAfterAllocation = counter.listings;
					expect(() => manager.allocateId()).toThrow("artifact_id_out_of_range");
					expect(await manager.exists("5")).toBe(true);
					expect(counter.listings).toBe(listingsAfterAllocation);
					counter.restore();
				}
			}
		}
	});

	it("gives a sync allocator its range error while a lookup refresh is in flight", async () => {
		const outOfRange = "9007199254740992";
		for (const targetKind of ["plain", "store"] as const) {
			const { store, dir } = await openRoot(0);
			fsSync.writeFileSync(path.join(dir, ".artifact-id-5"), "", { flag: "wx", mode: 0o600 });
			fsSync.writeFileSync(path.join(dir, "5.read.log"), "five", { flag: "wx", mode: 0o600 });
			fsSync.writeFileSync(path.join(dir, `${outOfRange}.log`), "big", { flag: "wx", mode: 0o600 });
			const manager = new ArtifactManager(targetKind === "store" ? store : dir);
			expect(await manager.exists("5")).toBe(true);
			const past = new Date(Date.now() - 1000);
			fsSync.utimesSync(dir, past, past);
			const refresh = manager.exists("5");
			expect(() => manager.allocateId()).toThrow("artifact_id_out_of_range");
			expect(await refresh).toBe(true);
		}
	});

	it("falls back to listing for a claim naming an overlong payload filename", async () => {
		const overlong = `5.${"a".repeat(256)}.log`;
		expect(Buffer.byteLength(overlong)).toBeGreaterThan(255);
		for (const targetKind of ["plain", "store"] as const) {
			for (const withPayload of [true, false]) {
				const { store, dir } = await openRoot(0);
				fsSync.writeFileSync(path.join(dir, ".artifact-id-5"), overlong, { flag: "wx", mode: 0o600 });
				if (withPayload) fsSync.writeFileSync(path.join(dir, "5.read.log"), "five", { flag: "wx", mode: 0o600 });
				const manager = new ArtifactManager(targetKind === "store" ? store : dir);
				if (withPayload) {
					expect(await manager.exists("5")).toBe(true);
					expect(await manager.getPath("5")).toBe(path.join(dir, "5.read.log"));
					expect(await manager.readRange("5")).toBe("five");
					expect(await consumeStream(await manager.openReadStream("5"))).toBe("five");
				} else {
					expect(await manager.exists("5")).toBe(false);
					expect(await manager.getPath("5")).toBeNull();
					await expect(manager.readRange("5")).rejects.toThrow("artifact://5 not found");
					await expect(manager.openReadStream("5")).rejects.toThrow("artifact://5 not found");
				}
			}
		}
	});

	it("leaves the dev-style empty claim when an overlong tool type fails publication", async () => {
		const toolType = "a".repeat(250);
		expect(Buffer.byteLength(`0.${toolType}.log`)).toBeGreaterThan(255);
		for (const targetKind of ["plain", "store"] as const) {
			const asyncManagerRoot = await openRoot(0);
			const asyncExpected =
				targetKind === "plain" || !asyncManagerRoot.store.hasRetainedAuthority()
					? "ENAMETOOLONG"
					: "durability_failed";
			const asyncManager = new ArtifactManager(
				targetKind === "store" ? asyncManagerRoot.store : asyncManagerRoot.dir,
			);
			await expect(asyncManager.save("x", toolType)).rejects.toThrow(asyncExpected);
			expect(fsSync.readFileSync(path.join(asyncManagerRoot.dir, ".artifact-id-0"))).toEqual(Buffer.alloc(0));
			expect(await asyncManager.exists("0")).toBe(false);

			const syncManagerRoot = await openRoot(0);
			const syncExpected =
				targetKind === "plain" || !syncManagerRoot.store.hasRetainedAuthority()
					? "ENAMETOOLONG"
					: "durability_failed";
			const syncManager = new ArtifactManager(targetKind === "store" ? syncManagerRoot.store : syncManagerRoot.dir);
			const { id } = await syncManager.allocatePath(toolType);
			expect(id).toBe("0");
			expect(fsSync.readFileSync(path.join(syncManagerRoot.dir, ".artifact-id-0"))).toEqual(Buffer.alloc(0));
			expect(() => syncManager.publishAllocatedSync(id, toolType, Buffer.from("x"))).toThrow(syncExpected);
			expect(await syncManager.exists("0")).toBe(false);
		}
	});

	it("empties a named claim when a sync publication with another overlong tool type fails", async () => {
		const toolType = "a".repeat(250);
		for (const targetKind of ["plain", "store"] as const) {
			const { store, dir } = await openRoot(0);
			const manager = new ArtifactManager(targetKind === "store" ? store : dir);
			const { id } = await manager.allocatePath("read");
			expect(await fsp.readFile(path.join(dir, ".artifact-id-0"), "utf8")).toBe("0.read.log");
			const expected =
				targetKind === "plain" || !store.hasRetainedAuthority() ? "ENAMETOOLONG" : "durability_failed";
			expect(() => manager.publishAllocatedSync(id, toolType, Buffer.from("x"))).toThrow(expected);
			expect(fsSync.readFileSync(path.join(dir, ".artifact-id-0"))).toEqual(Buffer.alloc(0));
			expect(await manager.exists("0")).toBe(false);
		}
	});

	it.skipIf(process.platform !== "linux")(
		"leaves an empty claim when a path-backed store publication cannot fit",
		async () => {
			const previous = ManagedSessionStorageTestHooks.forcePathBacked;
			ManagedSessionStorageTestHooks.forcePathBacked = true;
			try {
				const toolType = "a".repeat(204);
				const asyncRoot = await openRoot(0);
				const asyncManager = new ArtifactManager(asyncRoot.store);
				await expect(asyncManager.save("x", toolType)).rejects.toThrow("ENAMETOOLONG");
				expect(fsSync.readFileSync(path.join(asyncRoot.dir, ".artifact-id-0"))).toEqual(Buffer.alloc(0));
				expect(await asyncManager.exists("0")).toBe(false);

				const syncRoot = await openRoot(0);
				const syncManager = new ArtifactManager(syncRoot.store);
				const { id } = await syncManager.allocatePath(toolType);
				expect(id).toBe("0");
				expect(fsSync.readFileSync(path.join(syncRoot.dir, ".artifact-id-0"))).toEqual(Buffer.alloc(0));
				expect(() => syncManager.publishAllocatedSync(id, toolType, Buffer.from("x"))).toThrow("ENAMETOOLONG");
				expect(await syncManager.exists("0")).toBe(false);
			} finally {
				if (previous === undefined) delete ManagedSessionStorageTestHooks.forcePathBacked;
				else ManagedSessionStorageTestHooks.forcePathBacked = previous;
			}
		},
	);

	it.skipIf(process.platform !== "linux")(
		"empties a path-backed store claim when demotion runs near PATH_MAX",
		async () => {
			const previous = ManagedSessionStorageTestHooks.forcePathBacked;
			ManagedSessionStorageTestHooks.forcePathBacked = true;
			try {
				const { root } = await openRoot(0);
				let dir = path.join(root, "deep");
				await fsp.mkdir(dir, { mode: 0o700 });
				while (Buffer.byteLength(dir) < 3900) {
					dir = path.join(dir, "d".repeat(100));
					await fsp.mkdir(dir, { mode: 0o700 });
				}
				const remaining = 4032 - Buffer.byteLength(dir) - 1;
				if (remaining > 0) {
					dir = path.join(dir, "e".repeat(remaining));
					await fsp.mkdir(dir, { mode: 0o700 });
				}
				expect(Buffer.byteLength(dir)).toBe(4032);
				const store = new ManagedSessionDescendantStore(managedDirectoryRoot(root), dir);
				stores.push(store);
				const manager = new ArtifactManager(store);
				const { id } = await manager.allocatePath("read");
				expect(await fsp.readFile(path.join(dir, ".artifact-id-0"), "utf8")).toBe("0.read.log");
				expect(() => manager.publishAllocatedSync(id, "a".repeat(204), Buffer.from("x"))).toThrow("ENAMETOOLONG");
				expect(fsSync.readFileSync(path.join(dir, ".artifact-id-0"))).toEqual(Buffer.alloc(0));
			} finally {
				if (previous === undefined) delete ManagedSessionStorageTestHooks.forcePathBacked;
				else ManagedSessionStorageTestHooks.forcePathBacked = previous;
			}
		},
	);

	it.skipIf(process.platform !== "linux")(
		"preserves a deep path-backed claim on fail-closed preflight and uses the directory-fd demotion branch",
		async () => {
			const previous = ManagedSessionStorageTestHooks.forcePathBacked;
			ManagedSessionStorageTestHooks.forcePathBacked = true;
			try {
				const { root } = await openRoot(0);
				let dir = path.join(root, "deep");
				await fsp.mkdir(dir, { mode: 0o700 });
				while (Buffer.byteLength(dir) < 3900) {
					dir = path.join(dir, "d".repeat(100));
					await fsp.mkdir(dir, { mode: 0o700 });
				}
				const remaining = 4070 - Buffer.byteLength(dir) - 1;
				if (remaining > 0) {
					dir = path.join(dir, "e".repeat(remaining));
					await fsp.mkdir(dir, { mode: 0o700 });
				}
				expect(Buffer.byteLength(dir)).toBe(4070);
				const store = new ManagedSessionDescendantStore(managedDirectoryRoot(root), dir);
				stores.push(store);
				const manager = new ArtifactManager(store);
				// Initializes the manager before the deep claim and receipt exist.
				await expect(manager.save("warm", "read")).rejects.toThrow("ENAMETOOLONG");
				const id = "1000000000000000";
				const withDirectoryFd = <T>(run: (named: (name: string) => string) => T): T => {
					const { O_RDONLY, O_DIRECTORY } = fsSync.constants;
					const directoryFd = fsSync.openSync(dir, O_RDONLY | (O_DIRECTORY ?? 0));
					try {
						return run(name => path.join(`/proc/self/fd/${directoryFd}`, name));
					} finally {
						fsSync.closeSync(directoryFd);
					}
				};
				withDirectoryFd(write => {
					fsSync.writeFileSync(write(`.artifact-id-${id}`), `${id}.b.log`, { flag: "wx", mode: 0o600 });
					fsSync.writeFileSync(write(".gjc-replace-cleanup-invalid"), "garbage", {
						flag: "wx",
						mode: 0o600,
					});
				});
				await expect(manager.replaceNamed(`${id}.a.log`, "two")).rejects.toThrow(
					"managed_replace_cleanup_receipt_invalid",
				);
				expect(withDirectoryFd(read => fsSync.readFileSync(read(`.artifact-id-${id}`), "utf8"))).toBe(
					`${id}.b.log`,
				);
				withDirectoryFd(remove => fsSync.unlinkSync(remove(".gjc-replace-cleanup-invalid")));
				await expect(manager.replaceNamed(`${id}.a.log`, "two")).rejects.toThrow("ENAMETOOLONG");
				expect(withDirectoryFd(read => fsSync.readFileSync(read(`.artifact-id-${id}`), "utf8"))).toBe("");
			} finally {
				if (previous === undefined) delete ManagedSessionStorageTestHooks.forcePathBacked;
				else ManagedSessionStorageTestHooks.forcePathBacked = previous;
			}
		},
	);

	it("empties a named claim when save fails after publishing its claim", async () => {
		for (const targetKind of ["plain", "store"] as const) {
			const { store, dir } = await openRoot(0);
			const manager = new ArtifactManager(targetKind === "store" ? store : dir);
			const assertOwner = () => {
				if (fsSync.existsSync(path.join(dir, ".artifact-id-0"))) throw new Error("Tool session owner changed");
			};
			await expect(manager.save("hello", "read", { assertOwner })).rejects.toThrow("Tool session owner changed");
			expect(fsSync.readFileSync(path.join(dir, ".artifact-id-0"))).toEqual(Buffer.alloc(0));
		}
	});

	it.skipIf(process.platform !== "linux")(
		"does not report a removed out-of-range descendant after a lookup cache",
		async () => {
			const { root } = await openRoot(0);
			const short = path.join(root, "short");
			await fsp.mkdir(short, { mode: 0o700 });
			const outOfRange = `9007199254740992.${"a".repeat(50)}.log`;
			fsSync.writeFileSync(path.join(short, outOfRange), "big", { flag: "wx", mode: 0o600 });
			fsSync.writeFileSync(path.join(short, ".artifact-id-5"), "", { flag: "wx", mode: 0o600 });
			fsSync.writeFileSync(path.join(short, "5.read.log"), "five", { flag: "wx", mode: 0o600 });
			let parent = path.join(root, "deep");
			await fsp.mkdir(parent, { mode: 0o700 });
			while (Buffer.byteLength(parent) < 3900) {
				parent = path.join(parent, "d".repeat(100));
				await fsp.mkdir(parent, { mode: 0o700 });
			}
			const tail = 4034 - Buffer.byteLength(parent) - 1;
			expect(tail).toBeGreaterThan(0);
			const deep = path.join(parent, "e".repeat(tail));
			expect(Buffer.byteLength(deep)).toBe(4034);
			fsSync.renameSync(short, deep);
			const manager = new ArtifactManager(deep);
			expect(await manager.exists("5")).toBe(true);
			const moved = path.join(root, "moved");
			fsSync.renameSync(deep, moved);
			fsSync.unlinkSync(path.join(moved, outOfRange));
			fsSync.renameSync(moved, deep);
			expect(await manager.save("x", "read")).toBe("6");
			expect(await manager.readRange("6")).toBe("x");
		},
	);

	it("returns not found before the legacy map for IDs longer than any filename", async () => {
		const { dir } = await openRoot(0);
		fsSync.writeFileSync(path.join(dir, "5.read.log"), "five", { flag: "wx", mode: 0o600 });
		const manager = new ArtifactManager(dir);
		const counter = installRootCounter(dir);
		const id = "9".repeat(255);
		expect(await manager.exists(id)).toBe(false);
		expect(await manager.getPath(id)).toBeNull();
		await expect(manager.readRange(id)).rejects.toThrow("not found");
		await expect(manager.openReadStream(id)).rejects.toThrow("not found");
		expect(counter.listings).toBe(0);
	});

	it("empties the claim before a named write adds a duplicate payload for the same ID", async () => {
		for (const targetKind of ["plain", "store"] as const) {
			const { store, dir } = await openRoot(0);
			const manager = new ArtifactManager(targetKind === "store" ? store : dir);
			const otherManager = new ArtifactManager(targetKind === "store" ? store : dir);
			await manager.save("one", "read");
			await manager.replaceNamed("0.other.log", "two");
			expect(fsSync.readFileSync(path.join(dir, ".artifact-id-0"))).toEqual(Buffer.alloc(0));
			expect(await fsp.readFile(path.join(dir, "0.other.log"), "utf8")).toBe("two");
			await expect(manager.exists("0")).rejects.toThrow("artifact://0 ambiguous id");
			await expect(otherManager.readRange("0")).rejects.toThrow("artifact://0 ambiguous id");
		}
	});

	it("leaves a duplicate ID ambiguous if a named write crashes after claim demotion", async () => {
		for (const targetKind of ["plain", "store"] as const) {
			const { store, dir } = await openRoot(0);
			const manager = new ArtifactManager(targetKind === "store" ? store : dir);
			await manager.save("one", "read");
			fsSync.writeFileSync(path.join(dir, "0.other.log"), "two", { flag: "wx", mode: 0o600 });
			await expect(manager.publishNamedNoReplace("0.other.log", Buffer.from("new"))).rejects.toThrow();
			expect(fsSync.readFileSync(path.join(dir, ".artifact-id-0"))).toEqual(Buffer.alloc(0));
			expect(await fsp.readFile(path.join(dir, "0.other.log"), "utf8")).toBe("two");
			await expect(manager.exists("0")).rejects.toThrow("artifact://0 ambiguous id");
			const freshManager = new ArtifactManager(targetKind === "store" ? store : dir);
			await expect(freshManager.readRange("0")).rejects.toThrow("artifact://0 ambiguous id");
		}
	});

	it("clears a read-only claim before a named write adds a duplicate", async () => {
		for (const targetKind of ["plain", "store", "pathbacked"] as const) {
			const previous = ManagedSessionStorageTestHooks.forcePathBacked;
			if (targetKind === "pathbacked") ManagedSessionStorageTestHooks.forcePathBacked = true;
			try {
				const { store, dir } = await openRoot(0);
				const manager = new ArtifactManager(targetKind === "plain" ? dir : store);
				await manager.save("one", "read");
				const claimPath = path.join(dir, ".artifact-id-0");
				fsSync.chmodSync(claimPath, 0o400);
				await manager.replaceNamed("0.other.log", "two");
				expect(fsSync.readFileSync(claimPath)).toEqual(Buffer.alloc(0));
				expect(await fsp.readFile(path.join(dir, "0.other.log"), "utf8")).toBe("two");
				await expect(manager.exists("0")).rejects.toThrow("artifact://0 ambiguous id");
			} finally {
				if (previous === undefined) delete ManagedSessionStorageTestHooks.forcePathBacked;
				else ManagedSessionStorageTestHooks.forcePathBacked = previous;
			}
		}
	});

	it.skipIf(process.platform !== "linux")(
		"does not mutate a claim when the legacy writer fence rejects a named write",
		async () => {
			const { dir } = await openRoot(0);
			fsSync.writeFileSync(path.join(dir, ".artifact-id-0"), "0.read.log", { flag: "wx", mode: 0o600 });
			fsSync.writeFileSync(path.join(dir, "0.read.log"), "one", { flag: "wx", mode: 0o600 });
			fsSync.writeFileSync(path.join(dir, "artifact-generation"), "", { flag: "wx", mode: 0o600 });
			const manager = new ArtifactManager(dir);
			await expect(manager.replaceNamed("0.other.log", "two")).rejects.toThrow("artifact_namespace_present");
			expect(await fsp.readFile(path.join(dir, ".artifact-id-0"), "utf8")).toBe("0.read.log");
			expect(fsSync.existsSync(path.join(dir, "0.other.log"))).toBe(false);
		},
	);

	it.skipIf(process.platform !== "linux")(
		"does not mutate a claim when sync publication is rejected by the writer fence",
		async () => {
			const { dir } = await openRoot(0);
			const manager = new ArtifactManager(dir);
			const { id } = await manager.allocatePath("read");
			fsSync.writeFileSync(path.join(dir, "artifact-generation"), "", { flag: "wx", mode: 0o600 });
			expect(() => manager.publishAllocatedSync(id, "other", Buffer.from("two"))).toThrow(
				"artifact_namespace_present",
			);
			expect(await fsp.readFile(path.join(dir, ".artifact-id-0"), "utf8")).toBe("0.read.log");
			expect(fsSync.existsSync(path.join(dir, "0.other.log"))).toBe(false);
		},
	);

	it.skipIf(process.platform !== "linux")(
		"preserves fail-closed claim evidence when a path-backed store rejects a named write",
		async () => {
			const previous = ManagedSessionStorageTestHooks.forcePathBacked;
			ManagedSessionStorageTestHooks.forcePathBacked = true;
			try {
				const { root, store, dir } = await openRoot(0);
				const manager = new ArtifactManager(store);
				await manager.save("one", "read");
				const claimPath = path.join(dir, ".artifact-id-0");
				expect(await fsp.readFile(claimPath, "utf8")).toBe("0.read.log");
				writeMalformedPendingReceipt(root, dir, ".gjc-replace-receipt-pending-bad.json");
				await expect(manager.replaceNamed("0.other.log", "two")).rejects.toThrow(
					"managed_replace_cleanup_receipt_invalid",
				);
				expect(await fsp.readFile(claimPath, "utf8")).toBe("0.read.log");
				expect(fsSync.existsSync(path.join(dir, "0.other.log"))).toBe(false);
			} finally {
				if (previous === undefined) delete ManagedSessionStorageTestHooks.forcePathBacked;
				else ManagedSessionStorageTestHooks.forcePathBacked = previous;
			}
		},
	);

	it.skipIf(process.platform !== "linux")(
		"preserves the published claim when publishExactText stops on a malformed receipt",
		async () => {
			const previous = ManagedSessionStorageTestHooks.forcePathBacked;
			ManagedSessionStorageTestHooks.forcePathBacked = true;
			try {
				const { root, store, dir } = await openRoot(0);
				const manager = new ArtifactManager(store);
				await manager.save("warm", "task");
				let claimName: string | undefined;
				let claimContent: string | undefined;
				const realPublish = store.publishNoReplace.bind(store);
				const publish = vi
					.spyOn(store, "publishNoReplace")
					.mockImplementation(async (relativePath, bytes, onPublished) => {
						await realPublish(relativePath, bytes, onPublished);
						if (!relativePath.startsWith(".artifact-id-")) return;
						claimName = relativePath;
						claimContent = await fsp.readFile(path.join(dir, relativePath), "utf8");
						writeMalformedPendingReceipt(root, dir, ".gjc-replace-receipt-pending-bad.json");
					});
				let outcome: ArtifactPublishOutcome;
				try {
					outcome = await manager.publishExactText("candidate");
				} finally {
					publish.mockRestore();
				}
				if (outcome.outcome !== "failed") throw new Error("expected failed publication outcome");
				expect(outcome.diagnostic).toBe("managed_replace_cleanup_receipt_invalid");
				expect(claimName).toBeDefined();
				expect(claimContent).toBe("1.evicted.log");
				expect(await fsp.readFile(path.join(dir, claimName!), "utf8")).toBe(claimContent!);
				// publishAllocatedSync must likewise preserve the claim after the same fail-closed refusal.
				const syncRoot = await openRoot(0);
				const syncManager = new ArtifactManager(syncRoot.store);
				const { id } = await syncManager.allocatePath("read");
				expect(await fsp.readFile(path.join(syncRoot.dir, ".artifact-id-0"), "utf8")).toBe("0.read.log");
				writeMalformedPendingReceipt(syncRoot.root, syncRoot.dir, ".gjc-replace-receipt-pending-bad.json");
				expect(() => syncManager.publishAllocatedSync(id, "other", Buffer.from("two"))).toThrow(
					"managed_replace_cleanup_receipt_invalid",
				);
				expect(await fsp.readFile(path.join(syncRoot.dir, ".artifact-id-0"), "utf8")).toBe("0.read.log");
			} finally {
				if (previous === undefined) delete ManagedSessionStorageTestHooks.forcePathBacked;
				else ManagedSessionStorageTestHooks.forcePathBacked = previous;
			}
		},
	);

	it("invalidates a cached lookup when output generation adds a payload after an empty claim", async () => {
		const { store, dir } = await openRoot(0);
		const manager = new ArtifactManager(store);
		await manager.save("one", "read");
		fsSync.writeFileSync(path.join(dir, ".artifact-id-0"), "");
		expect(await manager.exists("0")).toBe(true);
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const realPublish = store.publishNoReplace.bind(store);
		const publish = vi
			.spyOn(store, "publishNoReplace")
			.mockImplementation(async (relativePath, bytes, onPublished) => {
				if (relativePath.startsWith("0.") && relativePath.endsWith(".output")) {
					started.resolve();
					await release.promise;
				}
				return realPublish(relativePath, bytes, onPublished);
			});
		try {
			const generation = manager.publishManagedOutputGeneration(
				"selector.json",
				"0",
				Buffer.from("out"),
				Buffer.from("meta"),
			);
			await started.promise;
			expect(await manager.exists("0")).toBe(true);
			release.resolve();
			await generation;
		} finally {
			publish.mockRestore();
		}
		await expect(manager.exists("0")).rejects.toThrow("artifact://0 ambiguous id");
	});

	it.skipIf(process.platform !== "linux")(
		"leaves an oversized malformed claim untouched when a path-backed store adds a duplicate",
		async () => {
			const previous = ManagedSessionStorageTestHooks.forcePathBacked;
			ManagedSessionStorageTestHooks.forcePathBacked = true;
			try {
				const { store, dir } = await openRoot(0);
				const oversized = Buffer.alloc(10_000, 0x61);
				fsSync.writeFileSync(path.join(dir, ".artifact-id-0"), oversized, { flag: "wx", mode: 0o600 });
				fsSync.writeFileSync(path.join(dir, "0.read.log"), "one", { flag: "wx", mode: 0o600 });
				const manager = new ArtifactManager(store);
				await manager.replaceNamed("0.other.log", "two");
				expect(fsSync.readFileSync(path.join(dir, ".artifact-id-0"))).toEqual(oversized);
				await expect(manager.exists("0")).rejects.toThrow("artifact://0 ambiguous id");
			} finally {
				if (previous === undefined) delete ManagedSessionStorageTestHooks.forcePathBacked;
				else ManagedSessionStorageTestHooks.forcePathBacked = previous;
			}
		},
	);

	it.skipIf(process.platform !== "linux")("leaves a retained-store claim empty when its path cannot fit", async () => {
		const { root } = await openRoot(0);
		let dir = path.join(root, "deep");
		await fsp.mkdir(dir, { mode: 0o700 });
		while (Buffer.byteLength(dir) < 3900) {
			dir = path.join(dir, "d".repeat(100));
			await fsp.mkdir(dir, { mode: 0o700 });
		}
		const remaining = 4074 - Buffer.byteLength(dir) - 1;
		if (remaining > 0) {
			dir = path.join(dir, "e".repeat(remaining));
			await fsp.mkdir(dir, { mode: 0o700 });
		}
		expect(Buffer.byteLength(dir)).toBe(4074);
		fsSync.writeFileSync(path.join(dir, ".artifact-id-9999999"), "", { flag: "wx", mode: 0o600 });
		const store = new ManagedSessionDescendantStore(managedDirectoryRoot(root), dir);
		stores.push(store);
		const manager = new ArtifactManager(store);
		expect(await manager.save("x", "read")).toBe("10000000");
		const moved = path.join(root, "moved");
		fsSync.renameSync(dir, moved);
		expect(fsSync.readFileSync(path.join(moved, ".artifact-id-10000000"))).toEqual(Buffer.alloc(0));
		expect(await fsp.readFile(path.join(moved, "10000000.read.log"), "utf8")).toBe("x");
	});

	it("clears a claim before a second sync publication adds another payload", async () => {
		for (const targetKind of ["plain", "store"] as const) {
			const { store, dir } = await openRoot(0);
			const manager = new ArtifactManager(targetKind === "store" ? store : dir);
			const { id } = await manager.allocatePath("read");
			manager.publishAllocatedSync(id, "read", Buffer.from("one"));
			expect(await fsp.readFile(path.join(dir, ".artifact-id-0"), "utf8")).toBe("0.read.log");
			manager.publishAllocatedSync(id, "other", Buffer.from("two"));
			expect(fsSync.readFileSync(path.join(dir, ".artifact-id-0"))).toEqual(Buffer.alloc(0));
			await expect(manager.exists("0")).rejects.toThrow("artifact://0 ambiguous id");
		}
	});

	it("clears a claim before a managed output generation adds a payload for the ID", async () => {
		const { store, dir } = await openRoot(0);
		const manager = new ArtifactManager(store);
		await manager.save("one", "read");
		await manager.publishManagedOutputGeneration("selector.json", "0", Buffer.from("out"), Buffer.from("meta"));
		expect(fsSync.readFileSync(path.join(dir, ".artifact-id-0"))).toEqual(Buffer.alloc(0));
		await expect(manager.exists("0")).rejects.toThrow("artifact://0 ambiguous id");
	});

	it("clears a claim when replacing the same-named payload after a duplicate appears", async () => {
		const { dir } = await openRoot(0);
		const manager = new ArtifactManager(dir);
		await manager.save("one", "read");
		fsSync.unlinkSync(path.join(dir, "0.read.log"));
		fsSync.writeFileSync(path.join(dir, "0.other.log"), "two", { flag: "wx", mode: 0o600 });
		await manager.replaceNamed("0.read.log", "new");
		expect(fsSync.readFileSync(path.join(dir, ".artifact-id-0"))).toEqual(Buffer.alloc(0));
		expect(await fsp.readFile(path.join(dir, "0.read.log"), "utf8")).toBe("new");
		await expect(manager.exists("0")).rejects.toThrow("artifact://0 ambiguous id");
	});

	it.skipIf(process.platform !== "linux")("writes a named claim for a retained-store save near PATH_MAX", async () => {
		const { root } = await openRoot(0);
		let dir = path.join(root, "deep");
		await fsp.mkdir(dir, { mode: 0o700 });
		while (Buffer.byteLength(dir) < 3900) {
			dir = path.join(dir, "d".repeat(100));
			await fsp.mkdir(dir, { mode: 0o700 });
		}
		const remaining = 4045 - Buffer.byteLength(dir) - 1;
		if (remaining > 0) {
			dir = path.join(dir, "e".repeat(remaining));
			await fsp.mkdir(dir, { mode: 0o700 });
		}
		expect(Buffer.byteLength(dir)).toBe(4045);
		const store = new ManagedSessionDescendantStore(managedDirectoryRoot(root), dir);
		stores.push(store);
		const manager = new ArtifactManager(store);
		expect(await manager.save("deep", "read")).toBe("0");
		expect(await fsp.readFile(path.join(dir, ".artifact-id-0"), "utf8")).toBe("0.read.log");
		expect(await manager.readRange("0")).toBe("deep");
	});

	it("empties a claim when save fails after claim publication", async () => {
		{
			const { store, dir } = await openRoot(0);
			const manager = new ArtifactManager(store);
			let calls = 0;
			const assertOwner = () => {
				if (++calls === 7) throw new Error("Tool session owner changed");
			};
			await expect(manager.save("hello", "read", { assertOwner })).rejects.toThrow("Tool session owner changed");
			expect(fsSync.readFileSync(path.join(dir, ".artifact-id-0"))).toEqual(Buffer.alloc(0));
		}
		{
			const { store, dir } = await openRoot(0);
			const manager = new ArtifactManager(store);
			const realPublish = store.publishNoReplace.bind(store);
			const publish = vi
				.spyOn(store, "publishNoReplace")
				.mockImplementation(async (relativePath, bytes, onPublished) => {
					if (!relativePath.startsWith(".artifact-id-")) throw new Error("body publication failed");
					await realPublish(relativePath, bytes, onPublished);
				});
			try {
				await expect(manager.save("hello", "read")).rejects.toThrow("body publication failed");
			} finally {
				publish.mockRestore();
			}
			expect(fsSync.readFileSync(path.join(dir, ".artifact-id-0"))).toEqual(Buffer.alloc(0));
		}
	});

	it("leaves an empty claim when a plain staging filename exceeds NAME_MAX", async () => {
		const toolType = "a".repeat(204);
		expect(Buffer.byteLength(`0.${toolType}.log`)).toBe(210);
		const asyncRoot = await openRoot(0);
		const asyncManager = new ArtifactManager(asyncRoot.dir);
		await expect(asyncManager.save("x", toolType)).rejects.toThrow("ENAMETOOLONG");
		expect(fsSync.readFileSync(path.join(asyncRoot.dir, ".artifact-id-0"))).toEqual(Buffer.alloc(0));
		expect(await asyncManager.exists("0")).toBe(false);

		const syncRoot = await openRoot(0);
		const syncManager = new ArtifactManager(syncRoot.dir);
		const { id } = await syncManager.allocatePath(toolType);
		expect(id).toBe("0");
		expect(fsSync.readFileSync(path.join(syncRoot.dir, ".artifact-id-0"))).toEqual(Buffer.alloc(0));
		expect(() => syncManager.publishAllocatedSync(id, toolType, Buffer.from("x"))).toThrow("ENAMETOOLONG");
		expect(await syncManager.exists("0")).toBe(false);
	});

	it.skipIf(process.platform !== "linux")(
		"falls back to listing when a named claim joined path exceeds PATH_MAX",
		async () => {
			const { root } = await openRoot(0);
			let dir = path.join(root, "deep");
			await fsp.mkdir(dir, { mode: 0o700 });
			while (Buffer.byteLength(dir) < 3900) {
				dir = path.join(dir, "d".repeat(100));
				await fsp.mkdir(dir, { mode: 0o700 });
			}
			const missing = `5.${"a".repeat(204)}.log`;
			expect(Buffer.byteLength(missing)).toBe(210);
			expect(Buffer.byteLength(path.join(dir, missing))).toBeGreaterThan(4095);
			expect(Buffer.byteLength(path.join(dir, ".artifact-id-5"))).toBeLessThanOrEqual(4095);
			fsSync.writeFileSync(path.join(dir, ".artifact-id-5"), missing, { flag: "wx", mode: 0o600 });
			const store = new ManagedSessionDescendantStore(managedDirectoryRoot(root), dir);
			stores.push(store);
			for (const target of [dir, store]) {
				const manager = new ArtifactManager(target);
				expect(await manager.exists("5")).toBe(false);
				expect(await manager.getPath("5")).toBeNull();
				await expect(manager.readRange("5")).rejects.toThrow("artifact://5 not found");
				await expect(manager.openReadStream("5")).rejects.toThrow("artifact://5 not found");
			}
		},
	);

	it("falls back to listing when a claim file is unusable", async () => {
		for (const targetKind of ["plain", "store"] as const) {
			for (const variant of [
				"symlink",
				"directory",
				"oversized",
				"mismatched",
				"stale-named",
				"hardlink",
			] as const) {
				const { store, dir } = await openRoot(0);
				fsSync.writeFileSync(path.join(dir, "5.read.log"), "five", { flag: "wx", mode: 0o600 });
				const claimPath = path.join(dir, ".artifact-id-5");
				if (variant === "symlink") fsSync.symlinkSync("5.read.log", claimPath);
				else if (variant === "directory") fsSync.mkdirSync(claimPath);
				else if (variant === "oversized")
					fsSync.writeFileSync(claimPath, "x".repeat(4097), { flag: "wx", mode: 0o600 });
				else if (variant === "mismatched")
					fsSync.writeFileSync(claimPath, "6.read.log", { flag: "wx", mode: 0o600 });
				else if (variant === "stale-named")
					fsSync.writeFileSync(claimPath, "5.other.log", { flag: "wx", mode: 0o600 });
				else {
					const source = path.join(dir, "claim-source");
					fsSync.writeFileSync(source, "", { flag: "wx", mode: 0o600 });
					fsSync.linkSync(source, claimPath);
				}
				const manager = new ArtifactManager(targetKind === "store" ? store : dir);
				expect(await manager.exists("5")).toBe(true);
				expect(await manager.getPath("5")).toBe(path.join(dir, "5.read.log"));
				expect(await manager.readRange("5")).toBe("five");
				expect(await consumeStream(await manager.openReadStream("5"))).toBe("five");
			}
		}
	});

	it("keeps sync allocateId claims empty and resolves their published payload", async () => {
		const { store, dir } = await openRoot(0);
		const manager = new ArtifactManager(store);
		await manager.save("warm", "read");
		const id = String(manager.allocateId());
		manager.publishAllocatedSync(id, "read", Buffer.from("sync"));
		expect(await fsp.readFile(path.join(dir, `.artifact-id-${id}`), "utf8")).toBe("");
		expect(await manager.readRange(id)).toBe("sync");
	});
});
