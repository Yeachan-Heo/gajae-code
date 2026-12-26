import { afterEach, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { ArtifactManager } from "../src/session/artifacts";
import { ManagedSessionDescendantStore, managedDirectoryRoot } from "../src/session/internal/managed-session-storage";

const roots: string[] = [];
const stores: ManagedSessionDescendantStore[] = [];

afterEach(async () => {
	for (const store of stores.splice(0).reverse()) store.close();
	for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});

async function fixture() {
	const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "artifact-reservations-")));
	roots.push(root);
	function manager() {
		const store = new ManagedSessionDescendantStore(managedDirectoryRoot(root), path.join(root, "artifacts"));
		stores.push(store);
		return new ArtifactManager(store);
	}
	const parent = manager();
	const store = parent.getManagedStore()!;
	const staged = parent.createAttemptStaging("candidate");
	stores.push(staged.getManagedStore()!);
	await staged.save("candidate", "bash");
	await staged.allocatePath("read");
	const beforePublish = vi.fn(() => {});
	return { parent, store, staged, manager, beforePublish };
}

it("claims the whole mapping, including an unpublished ID, before a stale peer can save another tool", async () => {
	const { parent, store, staged, manager } = await fixture();
	const peer = manager();
	await peer.replaceNamed("draft.txt", "prime the peer scan");
	const mapping = await parent.commitAttemptStaging(staged, "candidate", {
		beforePublish: async ids => {
			expect([...ids.values()]).toEqual(["0", "1"]);
			expect(store.readExpected(".artifact-id-0")).not.toBeNull();
			expect(store.readExpected(".artifact-id-1")).not.toBeNull();
			expect(await peer.save("peer", "read")).toBe("2");
		},
	});
	expect(await parent.readRange(mapping.get("0")!)).toBe("candidate");
	await parent.rollbackLastAttemptCommit("candidate");
	expect(await peer.readRange("2")).toBe("peer");
	expect(await parent.exists("0")).toBe(false);
});

it("races a fresh ordinary writer against a fresh staging parent without sharing numeric IDs", async () => {
	const { parent, staged, manager } = await fixture();
	const peer = manager();
	const [mapping, saved] = await Promise.all([
		parent.commitAttemptStaging(staged, "candidate"),
		peer.save("peer", "read"),
	]);
	expect([...mapping.values()]).not.toContain(saved);
	expect(Number(mapping.get("1"))).toBe(Number(mapping.get("0")) + 1);
	expect(await peer.readRange(saved)).toBe("peer");
	expect(await peer.readRange(mapping.get("0")!)).toBe("candidate");
});

it("advances past the whole candidate block before yielding on its first claim", async () => {
	const { parent, staged, store } = await fixture();
	const publish = store.publishNoReplace.bind(store);
	const spy = vi.spyOn(store, "publishNoReplace").mockImplementationOnce(async (name, bytes) => {
		expect(name).toBe(".artifact-id-0");
		expect(parent.allocateId()).toBe(2);
		await publish(name, bytes);
	});
	try {
		const mapping = await parent.commitAttemptStaging(staged, "candidate");
		expect([...mapping.values()]).toEqual(["0", "1"]);
	} finally {
		spy.mockRestore();
	}
});

it("keeps a partial prefix and skips the unclaimed suffix on a middle conflict", async () => {
	const { parent, staged, store, manager, beforePublish } = await fixture();
	await staged.allocatePath("tool");
	await parent.replaceNamed("draft.txt", "prime parent scan");
	await store.publishNoReplace(".artifact-id-1", Buffer.from("peer"));
	const mapping = await parent.commitAttemptStaging(staged, "candidate", { beforePublish });
	expect(beforePublish).toHaveBeenCalledTimes(1);
	expect([...mapping.values()]).toEqual(["3", "4", "5"]);
	expect(store.readExpected(".artifact-id-0")).not.toBeNull();
	expect(await fs.readFile(path.join(parent.dir, ".artifact-id-1"), "utf8")).toBe("peer");
	expect(store.readExpected(".artifact-id-2")).toBeNull();
	await parent.rollbackLastAttemptCommit("candidate");
	expect(await manager().save("resumed", "read")).toBe("6");
});

it("propagates claim I/O failure before remapping and never rewinds the in-memory block", async () => {
	const { parent, staged, store, beforePublish } = await fixture();
	const publish = store.publishNoReplace.bind(store);
	const failure = new Error("claim write failed");
	const spy = vi.spyOn(store, "publishNoReplace").mockImplementation(async (name, bytes) => {
		if (name === ".artifact-id-1") throw failure;
		await publish(name, bytes);
	});
	try {
		await expect(parent.commitAttemptStaging(staged, "candidate", { beforePublish })).rejects.toBe(failure);
		expect(beforePublish).not.toHaveBeenCalled();
		expect(store.readExpected(".artifact-id-0")).not.toBeNull();
		expect(await parent.exists("0")).toBe(false);
	} finally {
		spy.mockRestore();
	}
	expect(await parent.save("next", "read")).toBe("2");
});

it("bounds retries under continuous claim conflicts without remapping", async () => {
	const { parent, staged, store, beforePublish } = await fixture();
	const spy = vi.spyOn(store, "publishNoReplace").mockImplementation(async () => {
		throw new Error("destination_conflict");
	});
	try {
		await expect(parent.commitAttemptStaging(staged, "candidate", { beforePublish })).rejects.toThrow(
			"artifact_id_claim_limit_exceeded",
		);
		expect(spy).toHaveBeenCalledTimes(64);
		expect(beforePublish).not.toHaveBeenCalled();
	} finally {
		spy.mockRestore();
	}
	expect(parent.allocateId()).toBe(128);
});

it("rejects an overflowing block before claiming its safe prefix and permits the last single ID", async () => {
	const { parent, staged, store, beforePublish } = await fixture();
	const max = Number.MAX_SAFE_INTEGER;
	await store.publishNoReplace(`.artifact-id-${max - 1}`, new Uint8Array());
	await expect(parent.commitAttemptStaging(staged, "candidate", { beforePublish })).rejects.toThrow(
		"artifact_id_out_of_range",
	);
	expect(beforePublish).not.toHaveBeenCalled();
	expect(store.readExpected(`.artifact-id-${max}`)).toBeNull();
	expect(parent.allocateId()).toBe(max);
	await expect(parent.save("exhausted", "tool")).rejects.toThrow("artifact_id_out_of_range");
});
