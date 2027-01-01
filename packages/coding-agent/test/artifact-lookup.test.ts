import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fsSync from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { ArtifactManager } from "../src/session/artifacts";
import { ManagedSessionDescendantStore, managedDirectoryRoot } from "../src/session/internal/managed-session-storage";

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

describe("named-claim artifact lookup", () => {
	for (const inertCount of [8, 50_001]) {
		it(`visits zero root entries for hit and miss on every read method (${inertCount} inert siblings)`, async () => {
			const { store, dir } = await openRoot(inertCount);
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
			expect(await manager.getPath("999999")).toBeNull();
			await expect(manager.readRange("999999")).rejects.toThrow("not found");
			await expect(manager.openReadStream("999999")).rejects.toThrow("not found");
			expect(counter.visits).toBe(0);
			expect(counter.listings).toBe(0);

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

	it("caches an orphan empty-claim miss until root mtime or ctime changes", async () => {
		const { store, dir } = await openRoot(8);
		await store.publishNoReplace(".artifact-id-0", new Uint8Array());
		// Make the directory timestamp clearly older than the listing start so
		// the orphan-negative stamp is trusted (no product sleeps).
		await Bun.sleep(30);
		const manager = new ArtifactManager(store);
		const counter = installRootCounter(dir);

		expect(await manager.exists("0")).toBe(false);
		expect(counter.listings).toBe(1);
		expect(counter.visits).toBe(9);
		counter.visits = 0;

		expect(await manager.exists("0")).toBe(false);
		expect(await manager.getPath("0")).toBeNull();
		await expect(manager.readRange("0")).rejects.toThrow("not found");
		await expect(manager.openReadStream("0")).rejects.toThrow("not found");
		expect(counter.visits).toBe(0);
		expect(counter.listings).toBe(1);

		await store.publishNoReplace("0.read.log", Buffer.from("appeared"));
		expect(await manager.readRange("0")).toBe("appeared");
		expect(counter.listings).toBeGreaterThan(1);
		counter.visits = 0;
		const listings = counter.listings;
		expect(await manager.exists("0")).toBe(true);
		expect(await manager.readRange("0")).toBe("appeared");
		expect(counter.visits).toBe(0);
		expect(counter.listings).toBe(listings);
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

	it("keeps a named claim ambiguous with a surviving cached legacy payload", async () => {
		const { store, dir } = await openRoot(4);
		await store.publishNoReplace(".artifact-id-0", new Uint8Array());
		await store.publishNoReplace("0.read.log", Buffer.from("old"));
		const manager = new ArtifactManager(store);
		expect(await manager.readRange("0")).toBe("old");

		fsSync.unlinkSync(path.join(dir, ".artifact-id-0"));
		await store.publishNoReplace(".artifact-id-0", Buffer.from("0.bash.log"));
		await store.publishNoReplace("0.bash.log", Buffer.from("reused"));
		await expect(manager.readRange("0")).rejects.toThrow("ambiguous id");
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

	it("keeps a plain named claim ambiguous with a surviving legacy payload", async () => {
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
		await expect(manager.readRange("0")).rejects.toThrow("ambiguous id");
		await expect(new ArtifactManager(dir).readRange("0")).rejects.toThrow("ambiguous id");
	});

	it("reserves an unclaimed legacy payload ID before an own save", async () => {
		const { store } = await openRoot(4);
		const manager = new ArtifactManager(store);
		expect(await manager.save("zero", "read")).toBe("0");
		await store.publishNoReplace("1.old.log", Buffer.from("old"));
		const past = new Date(Date.now() - 1000);
		fsSync.utimesSync(manager.dir, past, past);
		expect(await manager.save("next", "read")).toBe("2");
		expect(await manager.readRange("2")).toBe("next");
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

	it("fails closed when a conflict retry refresh is unstable", async () => {
		const { store, dir } = await openRoot(1);
		const manager = new ArtifactManager(store);
		expect(await manager.exists("999999")).toBe(false);
		const publish = store.publishNoReplace.bind(store);
		let conflicted = false;
		const publishSpy = vi.spyOn(store, "publishNoReplace").mockImplementation(async (name, bytes) => {
			if (!conflicted && name === ".artifact-id-0") {
				conflicted = true;
				throw new Error("destination_conflict");
			}
			await publish(name, bytes);
		});
		restores.push(() => publishSpy.mockRestore());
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

		const saving = manager.save("next", "read").catch(error => error);
		await entered.promise;
		await publish("1.old.log", Buffer.from("old"));
		const past = new Date(Date.now() - 1000);
		fsSync.utimesSync(dir, past, past);
		release.resolve();
		const failure = await saving;
		expect(failure).toBeInstanceOf(Error);
		expect((failure as Error).message).toBe("artifact_lookup_state_unstable");
	});

	it("retries an unstable cold scan before allocating", async () => {
		const { store, dir } = await openRoot(1);
		const manager = new ArtifactManager(store);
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

		const first = manager.exists("999999").catch(error => error);
		await entered.promise;
		await store.publishNoReplace("0.old.log", Buffer.from("old"));
		const past = new Date(Date.now() - 1000);
		fsSync.utimesSync(dir, past, past);
		release.resolve();
		expect(await first).toBe(false);
		expect(await manager.save("next", "read")).toBe("1");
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

	it("does not list after managed output generation cleanup", async () => {
		const { store, dir } = await openRoot(8);
		const manager = new ArtifactManager(store);
		expect(await manager.exists("999999")).toBe(false);
		await manager.publishManagedOutputGeneration("selector.txt", "out", Buffer.from("one"), Buffer.from("meta-one"));
		await manager.publishManagedOutputGeneration("selector.txt", "out", Buffer.from("two"), Buffer.from("meta-two"));
		const counter = installRootCounter(dir);
		expect(await manager.exists("999999")).toBe(false);
		expect(counter.visits).toBe(0);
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
