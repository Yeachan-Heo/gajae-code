import { afterEach, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { ArtifactManager } from "../src/session/artifacts";
import { ManagedSessionDescendantStore, managedDirectoryRoot } from "../src/session/internal/managed-session-storage";

let root: string;
let store: ManagedSessionDescendantStore;

async function fixture(): Promise<ArtifactManager> {
	root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-artifact-allocation-"));
	store = new ManagedSessionDescendantStore(managedDirectoryRoot(root), path.join(root, "artifacts"));
	return new ArtifactManager(store);
}

afterEach(async () => {
	vi.restoreAllMocks();
	store?.close();
	if (root) await fs.rm(root, { recursive: true, force: true });
}, 60_000);

async function expectLiveBashOutput(manager: ArtifactManager, expectedId: string): Promise<void> {
	expect(() => store.captureTree("")).toThrow("artifact_capacity_exceeded");
	const publish = vi.spyOn(store, "publishNoReplace");
	const id = await manager.save("saved", "bash");
	expect(id).toBe(expectedId);
	expect(publish.mock.calls.filter(([name]) => name.startsWith(".artifact-id-"))).toHaveLength(1);
	expect(await manager.exists(id)).toBe(true);
	expect(await manager.getPath(id)).toBe(path.join(store.dir, `${id}.bash.log`));
	expect(await manager.readRange(id)).toBe("saved");
	expect(await new Response(await manager.openReadStream(id)).text()).toBe("saved");
}

it("resumes above top-level logs without replaying old claims or counting staging files", async () => {
	const seed = await fixture();
	await seed.save("seed", "bash");
	await store.publishNoReplace("41000.read.log", Buffer.from("prior"));
	await Bun.write(path.join(store.dir, ".staging", "attempt-1", ".artifact-id-999999"), "");
	const manager = new ArtifactManager(store);
	const capture = vi.spyOn(store, "captureTree").mockImplementation(() => {
		throw new Error("artifact_capacity_exceeded");
	});
	const publish = vi.spyOn(store, "publishNoReplace");
	const [reserved, saved] = await Promise.all([manager.allocatePath("read"), manager.save("output", "bash")]);
	expect([reserved.id, saved].sort()).toEqual(["41001", "41002"]);
	expect(publish.mock.calls.filter(([name]) => name.startsWith(".artifact-id-"))).toHaveLength(2);
	expect(manager.allocateId()).toBe(41003);
	expect(await manager.readRange(saved)).toBe("output");
	expect(capture).not.toHaveBeenCalled();
});

it.skipIf(process.platform === "win32")(
	"publishes and reads Bash output beyond the aggregate snapshot cap",
	async () => {
		const manager = await fixture();
		for (let i = 0; i < 5; i++) {
			const name = `${i}.tool.log`;
			await store.publishNoReplace(name, new Uint8Array());
			await fs.truncate(path.join(store.dir, name), 103 * 1024 * 1024);
		}
		await seedClaims(256);
		const publish = vi.spyOn(store, "publishNoReplace");
		const outputs = Array.from({ length: 5 }, (_, i) => `concurrent bash output ${i}\n`);
		const ids = await Promise.all(outputs.map(output => manager.save(output, "bash")));
		expect([...ids].sort()).toEqual(["256", "257", "258", "259", "260"]);
		expect(publish.mock.calls.filter(([name]) => name.startsWith(".artifact-id-"))).toHaveLength(5);
		expect(await Promise.all(ids.map(id => manager.readRange(id)))).toEqual(outputs);
		publish.mockRestore();
		await store.publishNoReplace(".artifact-id-39692", new Uint8Array());
		await expectLiveBashOutput(new ArtifactManager(store), "39693");
	},
	30_000,
);

async function seedClaims(count: number): Promise<void> {
	await seedClaimRange(0, count - 1);
}

async function seedClaimRange(first: number, last: number): Promise<void> {
	store.ensureDirectory();
	const batchSize = 32;
	for (let start = first; start <= last; start += batchSize) {
		const writes: Promise<void>[] = [];
		for (let id = start; id <= Math.min(last, start + batchSize - 1); id++) {
			writes.push(fs.writeFile(path.join(store.dir, `.artifact-id-${id}`), "", { flag: "wx", mode: 0o600 }));
		}
		// Drain the batch before cleanup even if one write fails.
		for (const result of await Promise.allSettled(writes)) {
			if (result.status === "rejected") throw result.reason;
		}
	}
}

it("publishes and reads Bash output beyond the snapshot entry cap", async () => {
	const manager = await fixture();
	const count = 50_001;
	await seedClaims(count);
	await expectLiveBashOutput(manager, String(count));
}, 120_000);

it("reserves short and mixed-extension names, excludes metadata and rejects duplicate IDs", async () => {
	const manager = await fixture();
	await store.publishNoReplace("0.log", Buffer.from("short"));
	await store.publishNoReplace("7.txt", Buffer.from("legacy"));
	await store.publishNoReplace("7.txt.meta.json", Buffer.from("{}"));
	await store.publishNoReplace("99.read.log.meta.json", Buffer.from("{}"));
	expect(await manager.save("new", "bash")).toBe("8");
	expect(await manager.readRange("0")).toBe("short");
	expect(await manager.readRange("7")).toBe("legacy");
	expect(await manager.exists("99")).toBe(false);
	await store.publishNoReplace("7.read.log", Buffer.from("second"));
	await expect(manager.readRange("7")).rejects.toThrow("ambiguous id");
	await expect(manager.getPath("7")).rejects.toThrow("ambiguous id");
	expect(await manager.readRange("8")).toBe("new");
});

it("fails closed on scan errors and allows a later initialization", async () => {
	const manager = await fixture();
	await store.publishNoReplace(".artifact-id-7", new Uint8Array());
	const invalid = `.artifact-id-${Number.MAX_SAFE_INTEGER + 1}`;
	await store.publishNoReplace(invalid, new Uint8Array());
	const publish = vi.spyOn(store, "publishNoReplace");
	await expect(manager.allocatePath("bash")).rejects.toThrow("artifact_id_out_of_range");
	expect(publish).not.toHaveBeenCalled();
	await fs.unlink(path.join(store.dir, invalid));
	expect((await manager.allocatePath("bash")).id).toBe("8");
});

it("refreshes stale async and sync allocators after a peer advances the namespace", async () => {
	const manager = await fixture();
	expect((await manager.allocatePath("bash")).id).toBe("0");
	await seedClaimRange(1, 40);
	expect((await manager.allocatePath("bash")).id).toBe("41");
	await seedClaimRange(42, 100);
	expect(manager.allocateId()).toBe(101);
});

for (const mode of ["async", "sync"]) {
	it(`refreshes again when a peer takes 63 IDs just after the first ${mode} refresh`, async () => {
		const manager = await fixture();
		expect((await manager.allocatePath("bash")).id).toBe("0");
		const publish = store.publishNoReplaceSync.bind(store);
		for (let id = 1; id <= 40; id++) publish(`.artifact-id-${id}`, new Uint8Array());
		const attempts: string[] = [];
		const beforeClaim = (name: string): void => {
			attempts.push(name);
			if (name === ".artifact-id-41") {
				for (let id = 41; id <= 103; id++) publish(`.artifact-id-${id}`, new Uint8Array());
			}
		};
		if (mode === "sync") {
			vi.spyOn(store, "publishNoReplaceSync").mockImplementation((name, bytes) => {
				beforeClaim(name);
				publish(name, bytes);
			});
		} else {
			const publishAsync = store.publishNoReplace.bind(store);
			vi.spyOn(store, "publishNoReplace").mockImplementation((name, bytes) => {
				beforeClaim(name);
				return publishAsync(name, bytes);
			});
		}
		const id = mode === "sync" ? String(manager.allocateId()) : (await manager.allocatePath("bash")).id;
		expect(id).toBe("104");
		expect(attempts[0]).toBe(".artifact-id-1");
		expect(attempts).toContain(".artifact-id-41");
		expect(attempts.length).toBeLessThanOrEqual(64);
	});
}

it("bounds both claim paths under continuous contention without rewinding the counter", async () => {
	const manager = await fixture();
	let attempts = 0;
	const conflict = (name: string): never => {
		if (attempts >= 128 || name !== `.artifact-id-${attempts++}`) throw new Error("unexpected claim");
		throw new Error("destination_conflict");
	};
	vi.spyOn(store, "publishNoReplace").mockImplementation(async name => conflict(name));
	vi.spyOn(store, "publishNoReplaceSync").mockImplementation(conflict);
	await expect(manager.allocatePath("bash")).rejects.toThrow("artifact_id_claim_limit_exceeded");
	expect(attempts).toBe(64);
	expect(() => manager.allocateId()).toThrow("artifact_id_claim_limit_exceeded");
	expect(attempts).toBe(128);
	vi.restoreAllMocks();
	const id = await manager.save("recovered", "bash");
	expect(id).toBe("128");
	expect(await manager.readRange(id)).toBe("recovered");
});

it("recovers on the very next save after exhausting 64 asynchronous claims", async () => {
	const manager = await fixture();
	let attempts = 0;
	const publish = vi.spyOn(store, "publishNoReplace").mockImplementation(async () => {
		if (++attempts > 64) throw new Error("unexpected claim");
		throw new Error("destination_conflict");
	});
	await expect(manager.save("failed", "bash")).rejects.toThrow("artifact_id_claim_limit_exceeded");
	expect(publish).toHaveBeenCalledTimes(64);
	publish.mockRestore();
	const id = await manager.save("retry", "bash");
	expect(id).toBe("64");
	expect(await manager.readRange(id)).toBe("retry");
});

it("saves on the final allowed claim and rejects the next ID beyond MAX_SAFE_INTEGER", async () => {
	const manager = await fixture();
	const max = Number.MAX_SAFE_INTEGER;
	await store.publishNoReplace(`.artifact-id-${max - 64}`, new Uint8Array());
	const publish = store.publishNoReplace.bind(store);
	const claims: string[] = [];
	vi.spyOn(store, "publishNoReplace").mockImplementation(async (name, bytes) => {
		if (name.startsWith(".artifact-id-")) {
			claims.push(name);
			if (claims.length < 64) throw new Error("destination_conflict");
		}
		return publish(name, bytes);
	});
	const id = await manager.save("last", "bash");
	expect(id).toBe(String(max));
	expect(await manager.readRange(id)).toBe("last");
	await expect(manager.save("overflow", "bash")).rejects.toThrow("artifact_id_out_of_range");
	expect(() => manager.allocateId()).toThrow("artifact_id_out_of_range");
	expect(claims).toEqual(Array.from({ length: 64 }, (_, i) => `.artifact-id-${max - 63 + i}`));
});
